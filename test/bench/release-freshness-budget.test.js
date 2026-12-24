import '../helpers/surface-helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Plexer, buildGraph } from '../../src/index.js';
import { callTool } from '../../src/mcp/tools.js';
import { ensureFreshChildren } from '../../src/graph/refresh.js';
import { createSpendQueue } from '../../bench/live-budget.js';

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'plexer-fresh-'));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    writeFileSync(join(root, 'a.js'), 'export function oldName(){return 1}');
    return root;
}

test('ordinary builds in one process cannot borrow a live graph lock', async t => {
    const root = fixture(t);
    const first = buildGraph(root);
    await Promise.all([first, assert.rejects(buildGraph(root, { lockTimeoutMs: 0 }), /waiting for graph build lock/)]);
    await buildGraph(root, { lockTimeoutMs: 0 });
});

test('failed builds release the lock for subsequent requests', async t => {
    const root = fixture(t);
    await assert.rejects(buildGraph(root, { get dirMtimes() { throw new Error('probe'); } }), /probe/);
    await buildGraph(root, { lockTimeoutMs: 0 });
});

test('per-call directory takes precedence for graph, semantic index and queries', async t => {
    const root = fixture(t);
    const p = new Plexer({ contextDir: 'constructor-index' });
    const opts = { contextDir: 'alternate' };
    const graph = await p.graph(root, { ...opts, semantic: true });
    assert.equal(graph.contextDir, join(root, opts.contextDir));
    assert.ok(graph.semantic.embedded > 0);
    assert.equal(existsSync(join(root, 'constructor-index')), false);
    assert.ok((await p.check(root, opts)).ok);
    assert.ok(p.ask(root, 'oldName', opts).hits.length);
    assert.match(JSON.stringify(p.skeleton(root, 'a.js', opts)), /oldName/);
    assert.match(JSON.stringify(p.read(root, ['a.js:oldName'], opts)), /return 1/);
});

test('MCP batch trace revalidates a completed request after external rename', async t => {
    const root = fixture(t);
    await buildGraph(root);
    const trace = target => callTool(root, 'plexer_batch', { ops: [{ op: 'trace', target }] });
    assert.match((await trace('oldName')).text, /a.js:oldName/);
    writeFileSync(join(root, 'a.js'), 'export function renamedNow(){return 1}');
    assert.equal((await trace('oldName')).isError, true);
    assert.match((await trace('renamedNow')).text, /a.js:renamedNow/);
});

test('workspace refresh honors relative child index and reports failed probes', async t => {
    const root = fixture(t);
    await buildGraph(root, { contextDir: 'alternate' });
    const result = await ensureFreshChildren(root, ['.'], {
        contextDir: 'alternate', autoBuild: false, probeDrift() { throw new Error('probe failed'); },
    });
    assert.equal(result.refreshed, false);
    assert.match(result.note, /probe failed/);
});

test('a delayed warm-up cannot overwrite concurrent charges or admit another arm past the limit', async () => {
    const budget = createSpendQueue(2);
    const remaining = [];
    const run = amount => budget.run(async left => {
        remaining.push(left);
        await new Promise(resolve => setImmediate(resolve));
        return { apiCostUsd: amount };
    });
    const results = await Promise.all([run(1), run(1.5), run(1)]);
    assert.equal(results[2], null);
    assert.deepEqual(remaining, [2, 1]);
    assert.equal(budget.spent, 2.5);
});

test('missing usage stops queued arms before dispatch', async () => {
    const budget = createSpendQueue(1);
    const first = budget.run(async () => ({ apiCostUsd: NaN }));
    const next = budget.run(() => assert.fail('ran after missing usage'));
    await assert.rejects(first, /Missing benchmark usage/);
    assert.equal(await next, null);
});

test('decimal charges cannot admit a fourth call at a 90 cent limit', async () => {
    const queue = createSpendQueue(0.9);
    const results = await Promise.all(Array.from({ length: 4 }, () => queue.run(async () => ({ apiCostUsd: 0.3 }))));
    assert.equal(results.filter(Boolean).length, 3);
});

test('the last cumulative report survives a failed continuation without double charging', async () => {
    const queue = createSpendQueue(1);
    await assert.rejects(queue.run(async (_, record) => {
        assert.equal(record(0.2), false);
        assert.equal(record(0.35), false);
        throw new Error('lost follow-up');
    }), /lost follow-up/);
    assert.equal(queue.spent, 0.35);
    assert.equal(await queue.run(() => assert.fail('called again')), null);
});
