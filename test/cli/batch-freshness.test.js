import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../../src/cli/cli-main.js';
import { buildGraph } from '../../src/graph/build.js';
import { probeDrift } from '../../src/graph/fingerprint.js';
import { formatLeanTurn0 } from '../../src/hooks/format.js';
import { callTool } from '../../src/mcp/tools.js';
import { closeSqliteStores } from '../../src/storage/sqlite-store.js';

async function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'plexer-batch-refresh-'));
    t.after(() => {
        closeSqliteStores();
        rmSync(root, { recursive: true, force: true });
    });
    writeFileSync(join(root, 'lib.js'), 'export function oldName() {}\n');
    await buildGraph(root, { graphOnly: true });
    return root;
}

async function batch(cwd, cmd, ...flags) {
    const res = { exit: 0, probes: 0, out: '', err: '' };
    await runCli(['node', 'plexer', 'batch', cmd, ...flags], {
        cwd, isCaptured: true,
        probeDrift: (...args) => { res.probes++; return probeDrift(...args); },
        writeOut: (s) => { res.out += s; },
        writeErr: (s) => { res.err += s; },
        exit: (code) => { res.exit = code; },
    });
    return res;
}

test('malformed batches fail before any command runs, including JSON and encoded input', async (t) => {
    const root = await fixture(t);
    const first = 'read lib.js:L1-L1';
    const list = JSON.stringify([first, { op: 'bogus' }]);
    for (const payload of [first + ' ;; bogus arg', list, Buffer.from(list).toString('base64url'), '[broken']) {
        const res = await batch(root, payload, '--json');
        assert.equal(res.exit, 1, payload);
        const result = JSON.parse(res.out);
        assert.deepEqual(result.results, []);
        assert.match(result.error, /item 2|segment 2|expected a JSON array/);
    }
    const text = await batch(root, first + ' ;; bogus arg');
    assert.equal(text.exit, 1);
    assert.equal(text.out, '');
    assert.match(text.err, /segment 2/);
});

test('a raw span read cannot suppress a later graph refresh after an external rename', async (t) => {
    const root = await fixture(t);
    writeFileSync(join(root, 'lib.js'), 'export function calculateTaxTotal() {}\n');
    const res = await batch(root, 'read lib.js:L1-L1 ;; skeleton lib.js');
    assert.equal(res.exit, 0, res.err);
    assert.match(res.out, /skeleton[\s\S]+calculateTaxTotal/);
    assert.doesNotMatch(res.out, /oldName/);
    const clean = await batch(root, 'skeleton lib.js ;; callers calculateTaxTotal');
    assert.equal(clean.exit, 0, clean.err);
    assert.equal(clean.probes, 1);
    const forced = await batch(root, 'skeleton lib.js ;; skeleton lib.js --refresh');
    assert.equal(forced.exit, 0, forced.err);
    assert.equal(forced.probes, 2);
});

test('batch line limits respect the option terminator and explicit inline values', async (t) => {
    const root = await fixture(t);
    const res = await batch(root, 'read -- lib.js:L1-L1 ;; read --limit=8 lib.js:L1-L1', '--max-lines', '3', '--json');
    assert.equal(res.exit, 0, res.err);
    const { results } = JSON.parse(res.out);
    assert.deepEqual(results[0].argv.slice(-4), ['--limit', '3', '--', 'lib.js:L1-L1']);
    assert.ok(results[1].argv.includes('--limit=8'));
    assert.ok(!results[1].argv.includes('--limit'));
});

test('custom indexes refresh after more than three external changes', async (t) => {
    const root = await fixture(t);
    const index = join(root, 'custom-index');
    const files = Array.from({ length: 5 }, (_, i) => join(root, 'fee' + i + '.js'));
    for (const [i, file] of files.entries()) writeFileSync(file, 'export function before' + i + '() {}\n');
    await buildGraph(root, { graphOnly: true, contextDir: index });
    for (const [i, file] of files.entries()) writeFileSync(file, 'export function newFeeAmount' + i + '() {}\n');
    const res = await batch(root, 'callers newFeeAmount3', '--dir', index);
    assert.equal(res.exit, 0, res.err);
    assert.match(res.out, /fee3\.js:L1/);
});

test('mixed CLI and MCP batches retain successful results and report failed steps', async (t) => {
    const root = await fixture(t);
    for (const flags of [[], ['--json']]) {
        const res = await batch(root, 'skeleton lib.js ;; read missing.js:L1-L2', ...flags);
        assert.equal(res.exit, 1);
        assert.match(res.out, /oldName/);
        assert.match(res.out, /missing.js/);
    }
    const mcp = await callTool(root, 'plexer_batch', { ops: [
        { op: 'read', spans: ['lib.js:L1-L1'] }, { op: 'invalid' },
    ] });
    assert.match(mcp.text, /oldName/);
    assert.match(mcp.text, /unsupported/);
    assert.match(mcp.text, /^\[plexer\] 1 of 2 operations failed \(steps 2\)/);
    assert.equal(mcp.isError, false);
});

test('lean context protects intact source pointers and budgets multilingual titles by byte', () => {
    const pointer = 'src/module.js:L1-L2';
    const hit = { title: '日本語'.repeat(100), pointer };
    const text = formatLeanTurn0({ hits: [hit] }, { maxPointerBytes: 120 });
    assert.ok(text.includes(pointer));
    assert.ok(Buffer.byteLength(text) <= 120);
    assert.equal(formatLeanTurn0({ hits: [hit] }, { maxPointerBytes: 12 }), null);
    const named = { title: 'calculateTax', pointer: 'tax.js:L1-L1', code: '1: function calculateTax() {}' };
    const mixed = formatLeanTurn0({ hits: [hit, named] }, { prompt: 'calculateTax', maxInlineTotalBytes: 160 });
    assert.match(mixed, /calculateTax.*complete/);
    assert.ok(Buffer.byteLength(mixed) <= 160);
});
