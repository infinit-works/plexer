import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildGraph } from '../../src/graph/build.js';
import { callTool, CODE_MODE_TOOLS } from '../../src/mcp/tools.js';
import { invalidateSpanIfModified } from '../../src/util/spans.js';

test('MCP budgets preserve later results and never hide clipped source on follow-up', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'plexer-delivery-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const lines = Array.from({ length: 340 }, (_, i) => `export const row${i} = "${'x'.repeat(88)}";`);
    writeFileSync(join(root, 'large.js'), lines.join('\n'));
    writeFileSync(join(root, 'small.js'), 'export const lastResult = true;\n');
    await buildGraph(root);
    const session = {};
    const batch = (ops) => callTool(root, 'plexer_batch', { ops }, undefined, session);
    const read = (span) => ({ op: 'read', spans: [span] });
    const limit = CODE_MODE_TOOLS.find((tool) => tool.name === 'plexer_batch').inputSchema.properties.ops.maxItems;
    const overflow = await batch(Array(limit + 1).fill(read('small.js:L1')));
    assert.equal(overflow.isError, true);
    assert.match(overflow.text, /at most 12/);
    const first = await batch([{ ...read('large.js:L1-L180'), full: true }, read('small.js:L1')]);
    assert.equal(first.isError, false, first.text.slice(0, 150));
    assert.ok(Buffer.byteLength(first.text) <= 14000);
    assert.match(first.text, /lastResult/);
    assert.doesNotMatch(first.text, /row179/);
    assert.equal(session.seenSpans._readSnapshots['large.js'], undefined);
    const next = await batch([read('large.js:L180'), read('small.js:L1')]);
    assert.match(next.text, /row179/);
    assert.match(next.text, /seen: small\.js/);
    const large = await callTool(root, 'plexer_read', { spans: ['large.js:L1-L340'], full: true }, undefined, session);
    assert.ok(Buffer.byteLength(large.text) <= 24000);
    assert.doesNotMatch(large.text, /row339/);
    assert.match((await batch([read('large.js:L340')])).text, /row339/);
});

test('MCP returns fresh lines after an external replacement preserving size and mtime', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'plexer-replace-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'sample.js');
    const replace = (value) => {
        const next = join(root, 'next.js');
        writeFileSync(next, Array.from({ length: 24 }, (_, n) => `export const row${n} = ${value};`).join('\n'));
        utimesSync(next, 1700000000, 1700000000);
        renameSync(next, path);
    };
    replace(1);
    await buildGraph(root);
    const session = {};
    const read = () => callTool(root, 'plexer_read', { spans: ['sample.js:L1-L24'] }, undefined, session);
    assert.match((await read()).text, /row17 = 1/);
    assert.doesNotMatch((await read()).text, /row17 = 1/);
    replace(2);
    assert.match((await read()).text, /row17 = 2/);
});

test('seen spans expire after sub-millisecond changes and deletions', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'plexer-mtime-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'sample.js');
    writeFileSync(path, 'export const a = 1;');
    const mtime = statSync(path).mtimeMs;
    const state = (stamp) => ({ seenSpans: { 'sample.js': [[1, 1]] }, seenMtimes: { 'sample.js': stamp } });
    assert.equal(invalidateSpanIfModified(state(mtime), 'sample.js', [root]), false);
    assert.equal(invalidateSpanIfModified(state(mtime - 0.5), 'sample.js', [root]), true);
    unlinkSync(path);
    assert.equal(invalidateSpanIfModified(state(mtime), 'sample.js', [root]), true);
});
