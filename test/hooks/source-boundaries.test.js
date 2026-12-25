import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildGraph } from '../../src/graph/build.js';
import { formatLeanTurn0, formatRetrieval, incomingEdges, relevantRetrieval } from '../../src/hooks/format.js';
import { formatAsk } from '../../src/ask/format-ask.js';
import { fitAgyEphemeral, fitTurnContext } from '../../src/hooks/agy-context.js';
import { queryPromptContext } from '../../src/hooks/prompt/pin.js';

const code = 'function calculateTax(value) {\n\n// Keep the rounding step.\nreturn Math.round(value * 0.1);\n}';
const tax = { pointer: 'src/tax.js:L1-L5', title: 'calculateTax', code, completeSpan: true };
const helper = '\n\n// same-file helper: roundTax (src/tax.js:L7-L7)\n7: const roundTax = Math.round;';

test('indexed caller lookup probes exact and longest suffix paths without enumerating files', () => {
    const nodes = ['tax.js', 'src/tax.js', 'app/src/tax.js', 'caller.js'].map((path, id) => ({ id, path }));
    const paths = new Map(nodes.map((n) => [n.path, [n]]));
    paths.entries = paths[Symbol.iterator] = () => assert.fail('enumerated paths');
    const edges = nodes.slice(0, 3).map(({ id }) => ({ source: 3, target: id }));
    for (const graph of [{ nodes, edges }, { nodes, edges, _nodesByPath: paths }]) {
        assert.deepEqual(incomingEdges(graph, 'C:\\project\\src\\tax.js', 'C:\\project'), [edges[1]]);
        assert.deepEqual(incomingEdges(graph, '/other/app/src/tax.js'), [edges[2]]);
        assert.deepEqual(incomingEdges(graph, 'pretax.js'), []);
    }
});

test('High tier drops only incoming relations repeated in visible call sites', () => {
    const caller = 'checkout (src/cart.js:L2-L7)';
    const hit = { ...tax, related: ['← ' + caller, '← refund (src/cart.js:L8-L9)', '→ ' + caller],
        callSites: [caller + ' → L5: calculateTax(x)'], wantsCallSites: true };
    const render = (h) => formatRetrieval({ hits: [h] }, 4, { budgetTier: 'high' });
    const text = render(hit);
    assert.doesNotMatch(text, /← checkout\(src/);
    assert.match(text, /← refund\(src/);
    assert.match(text, /→ checkout\(src/);
    assert.ok(text.includes(hit.callSites[0]));
    assert.match(render({ ...hit, wantsCallSites: false }), /← checkout\(src/);
    assert.match(render({ ...hit, callSites: Array(13).fill(hit.callSites[0]) }), /← checkout\(src/);
});

test('compact and CLI caller matching respects labels, path boundaries and clipped groups', () => {
    const hit = { ...tax, related: ['← other (cart.js:L1-L9)', '← refund (src/cart.js:L7-L8)'],
        callSites: ['checkout (src/cart.js:L1-L9) → L2: calculateTax(x)'] };
    const ask = { hits: [hit], query: 'calculateTax', mode: 'lexical' };
    for (const text of [formatLeanTurn0(ask), formatAsk(ask)]) {
        assert.match(text, /← other ?\(cart.js/);
        assert.match(text, /← refund ?\(src/);
    }
    const callSites = [...Array(5).fill(hit.callSites[0]), 'refund (src/cart.js:L7-L8) → L8: calculateTax(y)'];
    const clipped = formatLeanTurn0({ hits: [{ ...hit, callSites }] });
    assert.match(clipped, /…/);
    assert.match(clipped, /← refund\(src/);
});

test('packed call sites distinguish indirect callers with and without source quotes', () => {
    const hit = { ...tax, wantsCallSites: true, callSites: [
        'compute (src/cart.js:L2-L9) → L4: calculateTax(x)',
        'submit (src/orders.js:L8-L12) [via compute] [in 8: submit()] → L9: compute(cart)',
        'retry (src/retry.js:L3-L8) [via submit]',
        ...Array.from({ length: 10 }, (_, i) => `caller${i} (module${i}.js:L1-L3) → L2: calculateTax(x)`),
    ] };
    const ask = { hits: [hit], wantsCallSites: true };
    for (const text of [formatLeanTurn0(ask), formatRetrieval(ask, 4, { geminiProfile: true })]) {
        assert.ok(text.includes('compute@L4: calculateTax(x)'), text);
        assert.ok(text.includes('submit [via compute]@L9: compute(cart)'), text);
        assert.ok(text.includes('retry [via submit]'), text);
    }
});

test('a complete lean body retains internal comments but excludes appended helper spans', () => {
    const text = formatLeanTurn0({ hits: [{ ...tax, code: code + helper }] }, { prompt: 'Edit calculateTax' });
    assert.ok(text.includes('(complete)'));
    assert.ok(text.includes(code));
    assert.doesNotMatch(text, /roundTax/);
    const compact = formatLeanTurn0({ hits: [tax] }, { prompt: 'Edit calculateTax', maxInlineTotalBytes: 95 });
    assert.match(compact, /src\/tax.js:L1-L5/);
    assert.doesNotMatch(compact, /complete|function calculateTax/);
});

test('a shared helper is printed once and matching source comments stay', async (t) => {
    const repo = mkdtempSync(join(tmpdir(), 'plexer-boundaries-'));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    mkdirSync(join(repo, 'src'));
    const caller = (name, rate) => `import { roundTax } from "./round.js";\nexport function ${name}(value) {\n\n    // Keep the rounding step.\n    return roundTax(value * ${rate});\n}\n`;
    writeFileSync(join(repo, 'src/tax.js'), caller('calculateTax', 0.1));
    writeFileSync(join(repo, 'src/net.js'), caller('computeNet', 0.9));
    writeFileSync(join(repo, 'src/round.js'), 'export function roundTax(value) {\n    const cents = value * 100;\n    return Math.round(cents) / 100;\n}\n');
    await buildGraph(repo);
    for (const prompt of ['Update `calculateTax` in `src/tax.js` and `computeNet` in `src/net.js` to round up.', 'How do `calculateTax` and `computeNet` work?']) {
        const { hits } = queryPromptContext(repo, prompt, {});
        for (const file of ['src/tax.js', 'src/net.js']) {
            assert.match(hits.find((h) => h.pointer === `${file}:L2-L6`)?.code ?? '', /Keep the rounding step\.\n5: {5}return roundTax/, prompt);
        }
        assert.equal(hits.map((h) => h.code ?? '').join('\n').split('Math.round(cents)').length, 2, prompt);
    }
});

test('a second source that exceeds the byte cap keeps only its location', () => {
    const net = { pointer: 'src/net.js:L1-L5', title: 'computeNet', code: code.replace('calculateTax', 'computeNet'), completeSpan: true };
    const opts = { prompt: 'Edit calculateTax and computeNet' };
    const cap = Buffer.byteLength(formatLeanTurn0({ hits: [tax] }, opts)) + 40;
    const text = formatLeanTurn0({ hits: [tax, net] }, { ...opts, maxInlineTotalBytes: cap });
    assert.ok(text.includes(code), text);
    assert.ok(text.includes(net.pointer) && !text.includes('function computeNet'), text);
});

test('optional co-edit metadata yields to source locations under a tight byte cap', () => {
    const hits = [{ pointer: 'a.js:L1-L2', title: 'alpha' }, { pointer: 'b.js:L2-L4', title: 'beta' }];
    const text = formatLeanTurn0({ hits, isEditPrompt: true, coEditPointers: ['別'.repeat(80)] }, { maxPointerBytes: 80 });
    assert.ok(Buffer.byteLength(text) <= 80);
    assert.match(text, /alpha: a\.js:L1-L2/);
    assert.match(text, /beta: b\.js:L2-L4/);
    assert.doesNotMatch(text, /co-edits/);
});

test('optional sibling details cannot displace a later location when both named results fit', () => {
    const first = { title: 'openLedger', pointer: 'src/ledger.js:L2-L8' };
    const other = { title: 'validateLedger', pointer: 'src/validation/checkBillingRules.js:L12-L20' };
    const bytes = Buffer.byteLength(formatLeanTurn0({ hits: [first, other] }));
    const rich = { ...first, fileSiblings: ['ledgerTotal', 'sum'] };
    const text = formatLeanTurn0({ hits: [rich, other] }, { maxPointerBytes: bytes });
    assert.ok(Buffer.byteLength(text) <= bytes);
    for (const hit of [first, other]) assert.ok(text.includes(hit.pointer), text);
    const opts = { prompt: 'Fix calculateTax' };
    const cap = Buffer.byteLength(formatLeanTurn0({ hits: [tax, other] }, opts));
    const mixed = formatLeanTurn0({ hits: [tax, { ...other, fileSiblings: ['税率'] }] }, { ...opts, maxInlineTotalBytes: cap });
    assert.ok(Buffer.byteLength(mixed) <= cap);
    assert.ok(mixed.includes(other.pointer), mixed);
});

test('lean context repeats sibling lists only across different files or repositories', () => {
    const hits = ['a', 'a', 'b', 'a'].map((file, i) => ({
        pointer: `${file}.js:L${i + 1}`, title: 'handler' + i, fileSiblings: ['税率', 'round'],
        repoLabel: i === 3 ? 'other' : 'main',
    }));
    for (const prefix of [[], [tax]]) {
        const text = formatLeanTurn0({ hits: [...prefix, ...hits], isEditPrompt: true,
            coEditPointers: ['same.js', 'same.js', 'checks.js [test]'] }, { prompt: 'calculateTax' });
        const visible = prefix.length ? hits.slice(0, 3) : hits;
        for (const hit of visible) assert.ok(text.includes(hit.pointer), text);
        assert.equal(text.match(/members\/siblings:/g)?.length, visible.length - 1);
        assert.ok(text.includes('co-edits: same.js, checks.js [test]'));
    }
    for (const confidenceTier of ['exploratory', 'strong']) {
        const text = formatRetrieval({ hits, confidenceTier, isEditPrompt: true,
            coEditPointers: ['same.js', 'same.js', 'checks.js [test]'] });
        assert.equal(text.split('same.js').length, 2, text);
        assert.ok(text.includes('checks.js [test]'), text);
    }
});

test('compact pointers preserve arguments, qualifiers and distinct function names', () => {
    const hit = { title: 'charge · function', pointer: 'src/fees.js:L1-L3', pinned: true };
    for (const snippet of ['function charge(x, y = 1)', 'async function charge(x)', 'function chargeExtra(x)', 'function* charge(x)']) {
        const state = {};
        const text = relevantRetrieval({ hits: [{ ...hit, snippet }] }, state, 4, { leanTurn0: true });
        const expected = snippet.startsWith('function charge(') ? '(x, y = 1)' : snippet;
        assert.ok(text.includes(hit.title + ': ' + hit.pointer + ' — ' + expected), text);
        assert.deepEqual(state.injectedPointers, [hit.pointer]);
    }
});

test('named targets keep their locations under relation pressure and single lookups keep source', () => {
    const related = ['← validateOrder (src/order.js:L1-L8)'];
    const hits = ['first', 'second'].map(title => ({ title, pointer: title + '.js:L1-L4', pinned: true }));
    const linked = hits.map(h => ({ ...h, related }));
    const cap = Buffer.byteLength(formatLeanTurn0({ hits: linked }));
    const pointers = formatLeanTurn0({ hits: linked.map(h => ({ ...h, fileSiblings: ['extra'] })) }, { maxPointerBytes: cap });
    assert.equal(pointers.match(/validateOrder/g)?.length, 2);
    for (const h of hits) assert.ok(pointers.includes(h.pointer), pointers);
    const opts = { prompt: 'Explain calculateTax' };
    const plain = formatLeanTurn0({ hits: [tax] }, opts);
    const tight = { ...opts, maxInlineTotalBytes: Buffer.byteLength(plain), maxPointerBytes: 30 };
    assert.equal(formatLeanTurn0({ hits: [{ ...tax, related }] }, tight), plain);
    const callers = formatLeanTurn0({ hits: [{ ...tax, related }], wantsCallSites: true }, tight);
    assert.ok(callers.includes('validateOrder'), callers);
    const next = { ...hits[0], related };
    const mixedCap = Buffer.byteLength(formatLeanTurn0({ hits: [tax, hits[0]] }, opts));
    const mixed = formatLeanTurn0({ hits: [tax, next] }, { ...opts, maxInlineTotalBytes: mixedCap });
    assert.ok(mixed.includes(code) && mixed.includes(next.pointer), mixed);
});

test('missing source lines cannot hide a nested pointer or earn a complete label', () => {
    const child = { title: 'taxRate', pointer: 'src/tax.js:L4-L4' };
    for (const completeSpan of [undefined, true, false]) {
        const parent = { ...tax, code: '1: function calculateTax() {\n2: return 1;\n5: }', completeSpan };
        const ask = { hits: [parent, child] };
        for (const text of [formatLeanTurn0(ask, { prompt: 'Update calculateTax' }), formatRetrieval(ask)]) {
            assert.doesNotMatch(text, /\(complete\)/);
            assert.ok(text.includes(child.pointer), text);
        }
    }
});

test('a parent that loses its source to the byte cap retains member and contract locations', () => {
    const member = { title: 'taxRate', pointer: 'src/tax.js:L4-L4' };
    const ask = {
        hits: [tax, member], isEditPrompt: true,
        coupledArtifacts: [{ path: 'schema/tax.yaml', label: 'schema', siteLine: 4 }],
    };
    const opts = { prompt: 'Edit calculateTax' };
    const exact = Buffer.byteLength(formatLeanTurn0({ hits: [tax] }, opts));
    const clipped = formatLeanTurn0(ask, { ...opts, maxInlineTotalBytes: exact });
    assert.ok(clipped.includes('schema/tax.yaml:L4'), clipped);
    assert.ok(clipped.includes(member.pointer), clipped);
    assert.doesNotMatch(clipped, /complete/);
    const pointer = formatLeanTurn0(ask, { ...opts, maxInlineLines: 0 });
    assert.ok(pointer.includes(member.pointer), pointer);
    const full = formatLeanTurn0(ask, opts);
    assert.ok(full.includes('complete') && !full.includes(member.pointer), full);
    const big = { ...tax, code: code.replace('rounding step', '注'.repeat(2000)) };
    const normal = formatRetrieval({ hits: [big, member] });
    assert.ok(normal.includes(member.pointer), normal);
});

test('fitting a turn keeps coupled files and checks after a clipped secondary result', () => {
    const first = 'src/tax.js:L1-L5', second = 'src/store.js:L2-L3';
    const body = '[plexer] targets:\n1. tax: ' + first + ' (complete)\n```\n// note\n2. source data\n```';
    const secondary = ' 2. save: ' + second + '\n```\n2: ' + 'x'.repeat(600) + '\n```';
    const checks = 'coupled (check if contract changed): api/types.yaml:L21 (schema)\n\n[plexer] Verify the callers';
    const message = [body, secondary, checks].join('\n');
    const state = { injectedPointers: ['earlier.js:L1-L2', first, second] };
    assert.equal(fitTurnContext(state, message, 250), body + '\n' + checks);
    assert.deepEqual(state.injectedPointers, ['earlier.js:L1-L2', first]);
    for (const max of [0, 5, 18, 50, 80, 120, 400]) {
        const out = fitAgyEphemeral(message, max);
        assert.ok(out.length <= max);
        assert.equal((out.match(/^```/gm) ?? []).length % 2, 0);
    }
});

test('only displayed retrieval targets enter the next prompt history', () => {
    const state = { seenSpans: {} };
    const nested = { title: 'inner', pointer: 'src/tax.js:L2-L2' };
    const peer = { title: 'invoice', pointer: 'src/invoice.js:L8-L10' };
    const text = relevantRetrieval({ hits: [tax, nested, peer], confidenceTier: 'high' }, state, 2, { geminiProfile: true });
    assert.ok(text.includes(peer.pointer));
    assert.deepEqual(state.injectedPointers, [tax.pointer, peer.pointer]);
});
