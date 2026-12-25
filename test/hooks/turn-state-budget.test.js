import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readSpans } from '../../src/ask/read-spans.js';
import { ask as askRepo } from '../../src/ask/ask.js';
import { buildGraph } from '../../src/graph/build.js';
import { loadGraphCached } from '../../src/context/graph-store.js';
import { ensureFreshGraph } from '../../src/graph/refresh.js';
import { isClean, probeDrift } from '../../src/graph/fingerprint.js';
import { acquireLockIn, releaseLockIn } from '../../src/util/state.js';
import { buildPlanExecutionHandoff } from '../../src/hooks/agy/plan-handoff.js';
import { relevantRetrieval } from '../../src/hooks/format.js';
import { resolveNamedDefinitions } from '../../src/hooks/prompt/claude-pin.js';
import { queryPromptContext } from '../../src/hooks/prompt/pin.js';
import { computeCoEditPointers } from '../../src/hooks/prompt/search.js';
import { handleCodexPostTool, handleCodexPreTool, handleCodexTurn0 } from '../../src/hooks/adapters/codex.js';
import { handleAgyPreTool } from '../../src/hooks/adapters/agy.js';
import { formatWorkingSetAnchor, recordWorkingSetCheck, recordWorkingSetEdit } from '../../src/hooks/agy/working-set.js';
import { appendPendingAdvisory, editedFilePaths, handleAgyPostTool } from '../../src/hooks/engine/post-tool.js';
import { handleAgyPreInvocation, refreshWorkspaceDirs, runSharedTurn0Query } from '../../src/hooks/engine/turn0.js';
import { agySessionPath, emptyAgySession, readAgySession, resetSessionForCompaction } from '../../src/hooks/session.js';
import { closeSqliteStores, getSqliteMeta, openSqliteStore, setSqliteMeta } from '../../src/storage/sqlite-store.js';
import { registerCleanRepoChecker } from '../../src/util/read-cache.js';
import { applySeenSpansFilter, recordEmittedRetrievalTextSpans, stampSeenMtime } from '../../src/util/spans.js';

function fixture(t) {
    const repo = mkdtempSync(join(tmpdir(), 'plexer-turn-'));
    t.after(() => {
        closeSqliteStores();
        rmSync(repo, { recursive: true, force: true });
    });
    mkdirSync(join(repo, 'src'));
    return repo;
}

test('an extractor change invalidates the shared graph even with a matching sidecar', async (t) => {
    const repo = fixture(t);
    const out = join(repo, 'plexer');
    writeFileSync(join(repo, 'src/tax.js'), 'export function estimateTax(x) { return x; }\n');
    await buildGraph(repo);
    const store = openSqliteStore(out, { create: false });
    const stamp = getSqliteMeta(store, 'extractor_stamp');
    assert.ok(stamp);
    setSqliteMeta(store, 'extractor_stamp', 'older-extractor');
    assert.equal(probeDrift(repo, out), null);
    const verified = await refreshWorkspaceDirs([repo], { inlineRefreshBudgetMs: 5000 });
    assert.ok(verified.has(repo));
    assert.equal(getSqliteMeta(openSqliteStore(out, { create: false }), 'extractor_stamp'), stamp);
    assert.ok(isClean(probeDrift(repo, out)));
});

test('a lost fingerprint during lock contention forces a fresh file walk', async (t) => {
    const repo = fixture(t);
    const out = join(repo, 'plexer'), cache = join(out, '.cache');
    const file = join(repo, 'src/billing.js');
    writeFileSync(file, 'export function subtotal() { return 1; }\n');
    await buildGraph(repo);
    writeFileSync(file, 'export function subtotal() { return 1000; }\n');
    assert.ok(acquireLockIn(cache));
    const refresh = ensureFreshGraph(repo);
    try {
        const fp = readdirSync(cache).find((f) => f.startsWith('fingerprint') && f.endsWith('.json'));
        renameSync(join(cache, fp), join(cache, 'retired'));
        writeFileSync(join(repo, 'src/added.js'), 'export function additionalEntry() { return true; }\n');
    } finally {
        releaseLockIn(cache);
    }
    assert.equal((await refresh).refreshed, true);
    assert.ok(loadGraphCached(out).nodes.some((node) => node.name === 'additionalEntry'));
    assert.ok(isClean(probeDrift(repo, out)));
});

test('a concurrent graph refresh can finish before the prompt acquires the lock', async (t) => {
    const repo = fixture(t);
    const file = join(repo, 'src', 'billing.js');
    writeFileSync(file, 'export function subtotal() { return 1; }\n');
    await buildGraph(repo);
    writeFileSync(file, '// moved\nexport function subtotal() { return 2; }\n');
    const opts = {
        inlineRefreshBudgetMs: 5000,
        withRepoLock: async (root, run) => {
            await buildGraph(root);
            return run();
        },
    };
    assert.ok((await refreshWorkspaceDirs([repo], opts)).has(repo));

    writeFileSync(file, '// moved again\n\nexport function subtotal() { return 3; }\n');
    for (const result of [{ refreshed: false }, { refreshed: false, note: 'busy' }, { timedOut: true }]) {
        const verified = await refreshWorkspaceDirs([repo], {
            withRepoLock: () => result, scheduleRefresh() {},
        });
        assert.equal(verified.has(repo), false);
    }
});

test('edit context keeps a downstream dependency and a test when many callers compete', async (t) => {
    const repo = fixture(t);
    writeFileSync(join(repo, 'limits.js'), 'export function clamp(n) { return Math.min(n, 42); }\n');
    writeFileSync(join(repo, 'billing.js'), "import {clamp} from './limits.js';\nexport function normalizeQuota(n) { return clamp(Math.round(n)); }\n");
    const header = "import {normalizeQuota} from './billing.js';\n";
    for (let i = 0; i < 9; i++) {
        writeFileSync(join(repo, `client${i}.js`), header + `export function dispatch${i}(n) { return normalizeQuota(n); }\n`);
    }
    writeFileSync(join(repo, 'billing.test.js'), header + 'export function verify() { return normalizeQuota(6) === 6; }\n');
    await buildGraph(repo);
    const rawPrompt = 'Fix `normalizeQuota()` in `billing.js` to round down.';
    for (const hostKind of ['codex', 'agy']) {
        const out = runSharedTurn0Query({ indexedDirs: [repo], rawPrompt, input: {}, agyState: {}, hostKind });
        assert.match(out, /client\d+\.js:L2/);
        assert.match(out, /limits\.js:L1/);
        assert.match(out, /billing\.test\.js/);
        assert.ok((out.match(/co-edits: (.*)/)?.[1].split(', ').length ?? 0) <= 2);
    }
});

test('co-edit peers ignore broken and type-only links and fill spare slots in either direction', () => {
    const nodes = ['root', 'a', 'b', 'c', 'd', 'e'].map((id) => ({ id, name: id, path: id + '.js', kind: 'function', span: 'L1-L2' }));
    const peers = (edges) => computeCoEditPointers(null, { nodes, edges }, [{ pointer: 'root.js:L1-L2' }]);
    const incoming = ['a', 'b'].map((source) => ({ source, relation: 'calls', target: 'root' }));
    const outgoing = [
        { source: 'root', relation: 'calls', target: 'a', broken: true },
        { source: 'root', relation: 'calls', target: 'b', typeOnly: true },
        { source: 'root', relation: 'interface_dispatch', target: 'c' },
        { source: 'root', relation: 'calls', target: 'd' },
    ];
    assert.deepEqual(peers(incoming), ['a.js:L1-L2 (← root)', 'b.js:L1-L2 (← root)']);
    assert.deepEqual(peers(outgoing), ['c.js:L1-L2 (→ root)', 'd.js:L1-L2 (→ root)']);
    assert.deepEqual(peers([...incoming, ...outgoing]), ['a.js:L1-L2 (← root)', 'c.js:L1-L2 (→ root)']);
});

test('qualified edit paths select the intended definition across duplicate modules', async (t) => {
    const repo = fixture(t);
    const paths = ['src/rates.js', 'legacy/src/rates.js', 'billing/rates.js'];
    const graph = { nodes: [] };
    for (const [index, path] of paths.entries()) {
        mkdirSync(join(repo, path, '..'), { recursive: true });
        writeFileSync(join(repo, path), `export function calculateRate(x) { return x * ${index + 1}; }\n`);
        graph.nodes.push({ path, id: path + '#calculateRate', name: 'calculateRate', kind: 'function', span: 'L1-L1' });
    }
    await buildGraph(repo);
    const pins = (prompt) => resolveNamedDefinitions(graph, prompt, { hintFiles: [paths[0], paths[2]] }).map((p) => p.node.path);
    for (const path of ['legacy/src/rates.js', 'legacy\\src\\rates.js']) {
        const rawPrompt = 'Fix `calculateRate()` in `' + path + '` to round the result.';
        assert.deepEqual(pins(rawPrompt), [paths[1]]);
        for (const hostKind of ['codex', 'agy']) {
            const text = runSharedTurn0Query({ indexedDirs: [repo], rawPrompt, hostKind, input: {}, agyState: {} });
            assert.match(text, /legacy\/src\/rates\.js/);
            assert.match(text, /return x \* 2/);
            assert.doesNotMatch(text, /return x \* [13]/);
        }
    }
    const compare = 'Compare `calculateRate()` in `src/rates.js` and `billing/rates.js`.';
    assert.deepEqual(new Set(pins(compare)), new Set([paths[0], paths[2]]));
    for (const hostKind of ['codex', 'agy']) {
        const rawPrompt = 'Update `calculateRate()` in `src/rates.js` and `billing/rates.js` to round the result.';
        const text = runSharedTurn0Query({ indexedDirs: [repo], rawPrompt, hostKind, input: {}, agyState: {} });
        assert.match(text, /return x \* 1/);
        assert.match(text, /return x \* 3/);
        assert.doesNotMatch(text, /return x \* 2/);
    }
});

test('same-size replacements with restored timestamps refresh code and documentation in a warm session', async (t) => {
    const repo = fixture(t);
    const key = 'src/quota.js';
    const replace = (name, text) => {
        const tmp = join(repo, 'replacement.tmp');
        writeFileSync(tmp, text);
        utimesSync(tmp, 1700000000, 1700000000);
        renameSync(tmp, join(repo, name));
    };
    const source = (limit) => `export function normalizeQuota(value) { return Math.min(value, ${limit}); }\n`;
    replace(key, source(41));
    replace('README.md', '# Quota before\n\nLimit 41.\n');
    await buildGraph(repo);
    const readme = () => askRepo(repo, 'What is the quota limit?', { source: true }).hits.find((h) => h.pointer.startsWith('README.md:'))?.code;
    assert.match(readme(), /Quota before[^]*Limit 41/);
    const states = new Map([['codex', {}], ['agy', {}]]);
    const ask = (hostKind) => runSharedTurn0Query({
        indexedDirs: [repo], rawPrompt: 'Explain normalizeQuota in src/quota.js.', input: {}, hostKind, agyState: states.get(hostKind),
    });
    for (const host of states.keys()) {
        assert.match(ask(host), /Math.min\(value, 41\)/);
        assert.equal(ask(host), null);
    }
    // Simulate an edit before the watcher delivers its change event.
    registerCleanRepoChecker(() => true);
    t.after(() => registerCleanRepoChecker(null));
    replace(key, source(93));
    replace('README.md', '# Quota update\n\nLimit 93.\n');
    assert.match(readme(), /Quota update[^]*Limit 93/);
    for (const host of states.keys()) {
        const text = ask(host);
        assert.match(text, /Math.min\(value, 93\)/);
        assert.doesNotMatch(text, /value, 41/);
        assert.equal(ask(host), null);
    }
});

test('one unseen line survives span deduplication, direct reads and plan handoff', async (t) => {
    const repo = fixture(t);
    const key = 'src/limits.js', pointer = key + ':L1-L20';
    const lines = Array.from({ length: 20 }, (_, i) => `export const limit${i} = ${i};`);
    writeFileSync(join(repo, key), lines.join('\n') + '\n');
    await buildGraph(repo);
    const state = { seenSpans: { [key]: [[1, 9], [11, 20]] }, injectedPointers: [pointer] };
    stampSeenMtime(state, key, [repo]);
    const code = lines.map((l, i) => `${i + 1}: ${l}`).join('\n');
    const ask = { hits: [{ pointer, code, pinned: true, title: 'limits' }] };
    assert.equal(applySeenSpansFilter(ask, state.seenSpans).dedupedCount, 0);
    assert.match(relevantRetrieval(ask, state, 4, { leanTurn0: true }), /limit9 = 9/);
    const block = readSpans(repo, [pointer], { seenSpans: state.seenSpans, allowSeenStub: true }).blocks[0];
    assert.match(block.code, /limit9 = 9/);
    const handoff = buildPlanExecutionHandoff([repo], 'Update `src/limits.js:L1-L20`.', state);
    assert.match(handoff?.text, /limit9 = 9/);
    state.seenSpans[key] = [[1, 20]];
    assert.equal(applySeenSpansFilter(ask, state.seenSpans).dedupedCount, 1);
});

test('pointer budgets only mark displayed targets and allow later explicit source requests', () => {
    const state = { seenSpans: {} };
    const hits = Array.from({ length: 5 }, (_, i) => ({
        title: 'namedTarget' + i, pointer: 'src/target' + i + '.js:L1-L1', pinned: true,
    }));
    const text = relevantRetrieval({ hits }, state, 4, { leanTurn0: true, maxPointerBytes: 78 });
    assert.match(text, /target0.js/);
    assert.deepEqual(state.injectedPointers, [hits[0].pointer]);
    const body = { ...hits[0], code: '1: export const namedTarget0 = 12;' };
    assert.match(relevantRetrieval({ hits: [body] }, state, 4, { leanTurn0: true }), /namedTarget0 = 12/);
});

test('a skipped turn clears local guards and preserves session spans and handoffs', () => {
    const state = {
        ...emptyAgySession(), turn0Matched: true, turn0Delivered: 'pending', turn0EmitStep: 23,
        isEditPrompt: true, editTargetFiles: ['a.js'], turn0SeenKeys: ['a.js'],
        seenSpans: { 'a.js': [[1, 10]] }, pendingPlanHandoff: 'edit a.js', lastRetrievalText: 'old code',
    };
    assert.equal(runSharedTurn0Query({ indexedDirs: [process.cwd()], rawPrompt: 'thanks', input: {}, agyState: state }), null);
    const defaults = emptyAgySession();
    for (const key of ['turn0Matched', 'turn0Delivered', 'turn0EmitStep', 'turn0SeenKeys', 'isEditPrompt', 'editTargetFiles', 'lastRetrievalText']) {
        assert.deepEqual(state[key], defaults[key], key);
    }
    assert.deepEqual(state.seenSpans, { 'a.js': [[1, 10]] });
    assert.equal(state.pendingPlanHandoff, 'edit a.js');
});

test('Codex reuses a spaced path until an external edit changes its source', async (t) => {
    const repo = fixture(t);
    const key = 'src/billing page.js';
    const write = (value) => writeFileSync(join(repo, key), 'export function computeInvoiceTotal(x) { return x * ' + value + '; }\n');
    write(2);
    await buildGraph(repo);
    const opts = { sessionStore: new Map(), captureStdout: true };
    const ask = (verb) => handleCodexTurn0({ cwd: repo, session_id: 'repeat', prompt: verb + ' computeInvoiceTotal in `src/billing page.js`.' }, opts);
    const initial = await ask('Explain');
    assert.match(initial, /return x \* 2/);
    assert.doesNotMatch(initial, /billing page\.js\(L1-/);
    assert.deepEqual(opts.sessionStore.get('repeat').seenSpans, { [key]: [[1, 1]] });
    assert.doesNotMatch(await ask('Check') || '', /return x/);
    write(333);
    assert.match(await ask('Update'), /return x \* 333/);
});

test('displayed locations and source coverage stay separate for spaced paths', () => {
    const seen = {}, displayed = new Set();
    const text = ['1. Widget::run: src/ui controls.cpp:L1-L1', '```', '1: run()', '// caller in test/my suite.cpp:L9',
        '9: check()', '```', ' 2. src/other file.cpp:L7-L8'].join('\n');
    recordEmittedRetrievalTextSpans(seen, text, '', displayed);
    assert.deepEqual([...displayed], ['src/ui controls.cpp', 'src/other file.cpp']);
    assert.deepEqual(seen, { 'src/ui controls.cpp': [[1, 1]], 'test/my suite.cpp': [[9, 9]] });
});

test('Codex emits a hit without saving its body and clears it on the next turn', async (t) => {
    const repo = fixture(t);
    writeFileSync(join(repo, 'src/billing.js'), 'export function computeInvoiceTotal(x) { return x * 2; }\n');
    await buildGraph(repo);
    const opts = { sessionStore: new Map(), captureStdout: true };
    const input = { cwd: repo, session_id: 'codex-turn' };
    const out = await handleCodexTurn0({ ...input, prompt: 'Fix computeInvoiceTotal in src/billing.js to double the subtotal.' }, opts);
    assert.match(out, /computeInvoiceTotal/);
    const state = opts.sessionStore.get(input.session_id);
    assert.equal(state.turn0Matched, true);
    assert.equal(state.lastRetrievalText, null);
    await handleCodexTurn0({ ...input, prompt: 'thanks' }, opts);
    assert.equal(state.turn0Matched, false);
    assert.deepEqual(state.turn0SeenKeys, []);
});

test('Codex short follow-ups retain file and symbol focus, failures and pending checks without replaying source', async (t) => {
    const repo = fixture(t);
    writeFileSync(join(repo, 'src/billing.js'), 'export function computeInvoiceTotal(x) { return x * 2; }\n');
    await buildGraph(repo);
    const opts = { sessionStore: new Map(), captureStdout: true };
    const input = { cwd: repo, session_id: 'codex-focus' };
    const ask = (prompt) => handleCodexTurn0({ ...input, prompt }, opts);
    await ask('Fix computeInvoiceTotal in src/billing.js to double the subtotal.');
    const state = opts.sessionStore.get(input.session_id);
    recordWorkingSetCheck(state, 'npm test -- --token private-value', 1);
    recordWorkingSetCheck(state, 'npm run lint', 0);
    state.pendingContractChecks = [{ file: 'src/consumer.js', message: 'private-value' }];
    resetSessionForCompaction(state);
    const out = await ask('Fix the other one too.');
    assert.equal(out.split('[plexer working-set]').length, 2);
    assert.match(out, /verify: src\/consumer\.js.*unresolved: npm test.*src\/billing\.js.*computeInvoiceTotal/);
    assert.doesNotMatch(out, /private-value|double the subtotal|return x/);
    assert.doesNotMatch(JSON.stringify(state.workingSet), /private-value|double the subtotal|return x/);
    recordWorkingSetCheck(state, 'npm test -- --token private-value', 0);
    state.pendingContractChecks = [];
    assert.doesNotMatch(await ask('Continue'), /unresolved|verify:/);
    assert.match(await ask('Go with your recommendation.'), /working-set.*computeInvoiceTotal/);
    assert.doesNotMatch(await ask('thanks'), /working-set/);
    assert.doesNotMatch(await ask('Do not read any repository files. Continue.'), /working-set/);
    const other = fixture(t);
    writeFileSync(join(other, 'src/other.js'), 'export const other = 2;\n');
    await buildGraph(other);
    state.pendingContractChecks = [{ root: repo, file: 'src/consumer.js' }];
    state.pendingAdvisory = 'Check old billing files';
    state.injectedPointers = ['src/billing.js:L1-L1'];
    const switched = await handleCodexTurn0({ ...input, cwd: other, prompt: 'continue' }, opts);
    assert.doesNotMatch(switched, /consumer|computeInvoiceTotal|billing/);
    assert.deepEqual(state.injectedPointers, []);
    assert.equal(state.pendingContractChecks.length, 1);
});

test('Antigravity deduplicates a repeated prompt across processes without persisting the request', async (t) => {
    const repo = fixture(t);
    writeFileSync(join(repo, 'src/billing.js'), 'export function computeInvoiceTotal(x) { return x * 2; }\n');
    await buildGraph(repo);
    const sid = `agy-focus-${process.pid}-${Date.now()}`;
    t.after(() => rmSync(agySessionPath(sid), { force: true }));
    const ask = (prompt) => handleAgyPreInvocation({ conversationId: sid, workspacePaths: [repo], cwd: repo, prompt }, { captureStdout: true });
    const first = 'Fix computeInvoiceTotal in src/billing.js and preserve the private-marker.';
    assert.match(await ask(first), /computeInvoiceTotal/);
    assert.doesNotMatch(JSON.stringify(readAgySession(sid)), /private-marker/);
    assert.equal(await ask(first), '{}\n');
    assert.match(await ask('keep going'), /working-set.*computeInvoiceTotal/);
    assert.match(await ask('Follow your suggestion.'), /working-set.*computeInvoiceTotal/);
});

test('failed reads leave the requested file available to retry without losing other files', async (t) => {
    const repo = fixture(t);
    const path = join(repo, 'src/fees.js');
    writeFileSync(path, 'export function estimateFee() {}\n' + '// a line of code\n'.repeat(180));
    await buildGraph(repo);
    for (const agy of [false, true]) {
        const pre = agy ? handleAgyPreTool : handleCodexPreTool;
        const post = agy ? handleAgyPostTool : handleCodexPostTool;
        const opts = { captureStdout: true, sessionStore: new Map() };
        const input = agy
            ? { workspacePaths: [repo], conversationId: 'retry', toolCall: { name: 'read_file', args: { Path: path } } }
            : { cwd: repo, session_id: 'retry', tool_name: 'Read', tool_input: { file_path: 'src/fees.js' } };
        await pre(input, opts);
        const state = () => opts.sessionStore.get('retry');
        state().seenSpans['src/other.js'] = [[1, 20]];
        state().blockedReadKeys = ['src/fees.js:unbounded', 'src/other.js:unbounded'];
        state().lastWarnedReadKey = 'src/fees.js:unbounded';
        await post(agy ? { ...input, toolCall: { ...input.toolCall, output: { error: 'denied' } } }
            : { ...input, tool_response: { isError: true } }, opts);
        assert.deepEqual(state().blockedReadKeys, ['src/other.js:unbounded']);
        assert.equal(state().lastWarnedReadKey, null);
        assert.equal(state().seenSpans['src/fees.js'], undefined);
        assert.deepEqual(state().seenSpans['src/other.js'], [[1, 20]]);
        assert.doesNotMatch(await pre(input, opts), /already in context|deny/);
        assert.doesNotMatch(state().pendingAdvisory ?? '', /already in context/);
        await post({ ...input, tool_response: { text: 'Process exited with code 1' } }, opts);
        assert.ok(state().seenSpans['src/fees.js']);
        await post({ ...input, tool_response: { exit_code: 1 } }, opts);
        assert.equal(state().seenSpans['src/fees.js'], undefined);
    }
});

test('definition-only replies leave the body unread and follow-ups drop removed symbols', async (t) => {
    for (const run of [handleCodexTurn0, handleAgyPreInvocation]) {
        const repo = fixture(t);
        const file = join(repo, 'src/fees.js');
        writeFileSync(file, 'export function estimateFee(x) { return x * 3; }\n');
        await buildGraph(repo);
        const opts = { captureStdout: true, sessionStore: new Map() };
        const ask = (prompt) => run({ cwd: repo, workspacePaths: [repo], session_id: 'fees', conversationId: 'fees', prompt }, opts);
        const location = await ask('Where is `estimateFee` defined?');
        assert.match(location, /estimateFee.*src\/fees\.js:L1-L1/);
        assert.doesNotMatch(location, /return x|call sites|related/);
        assert.deepEqual(opts.sessionStore.get('fees').seenSpans, {});
        assert.match(await ask('How does estimateFee in src/fees.js work?'), /return x/);
        opts.sessionStore.get('fees').workingSet.focus.files = ['./src/fees.js'];
        assert.match(await ask('continue'), /estimateFee/);
        writeFileSync(file, 'export function calculateFee(x) { return x * 3; } // formerly estimateFee\n');
        const resumed = await ask('keep going');
        assert.match(resumed, /src\/fees\.js/);
        assert.doesNotMatch(resumed, /estimateFee/);
        rmSync(file);
        assert.doesNotMatch(await ask('resume'), /fees\.js|estimateFee/);
    }
});

test('focused prompts keep tests for each named target and skip weak unrelated prose', async (t) => {
    const repo = fixture(t);
    mkdirSync(join(repo, 'test'));
    writeFileSync(join(repo, 'src/billing.js'),'export function prepareInvoice(lines) { return lines.length; }\n');
    writeFileSync(join(repo, 'src/credits.js'),'export function authorizeCredit(items) { return items.length; }\n');
    writeFileSync(join(repo, 'test/credit.test.js'),"import {authorizeCredit} from '../src/credits.js';\nexport function testAuthorizeCredit() { return authorizeCredit([]); }\n");
    writeFileSync(join(repo, 'src/notes.js'),'export function summarizeNotes(items) { return "utilities to prepare"; }\n');
    writeFileSync(join(repo, 'test/invoice.test.js'),"import {prepareInvoice} from '../src/billing.js';\nexport function testPrepareInvoice() { return prepareInvoice([]); }\n");
    await buildGraph(repo);
    const files = (prompt) => new Set(queryPromptContext(repo, prompt).hits.map((h) => h.pointer.split(':')[0]));
    const single = files('Update prepareInvoice to check null.');
    assert.ok(single.has('src/billing.js') && single.has('test/invoice.test.js'));
    assert.ok(!single.has('src/notes.js'));
    const pair = files('Update authorizeCredit and prepareInvoice to check null.');
    for (const path of ['src/billing.js', 'src/credits.js', 'test/credit.test.js', 'test/invoice.test.js']) {
        assert.ok(pair.has(path), path);
    }
});

test('an unverified index can point at unchanged files but never label a different body', async (t) => {
    const repo = fixture(t);
    const file = join(repo, 'src/printer.js');
    const original = 'export function prepareLabel(width) { return width + 1; }\n';
    writeFileSync(file, original);
    await buildGraph(repo);
    for (const run of [handleCodexTurn0, handleAgyPreInvocation]) {
        let scheduled = 0;
        const ask = (prompt = 'Explain prepareLabel in src/printer.js.') => run({
            session_id: 'printer', conversationId: 'printer', cwd: repo, workspacePaths: [repo], prompt,
        }, {
            captureStdout: true, sessionStore: new Map(), probeDrift: () => null,
            scheduleRefresh() { scheduled++; },
        });
        writeFileSync(file, original);
        const hint = await ask();
        assert.match(hint, /prepareLabel.*printer\.js.*index pending/);
        assert.doesNotMatch(hint, /width|complete/);
        assert.equal(scheduled, 1);
        assert.doesNotMatch(await ask('Do not inspect the repo. Explain prepareLabel.'), /printer\.js/);
        assert.doesNotMatch(await ask('Explain prepareLabel without reading any repository files.'), /printer\.js/);
        assert.equal(scheduled, 1, 'no repository probe for a no-read request');
        for (const next of ['export function encodePayload(x) { return false; }', '// prepareLabel\n' + original]) {
            writeFileSync(file, next);
            assert.doesNotMatch(await ask(), /prepareLabel|encodePayload|complete/);
        }
    }
});

test('a local document edit skips graph probes and reminders until the next code task', async (t) => {
    const repo = fixture(t);
    writeFileSync(join(repo, 'billing.json'), '{"count":1}');
    writeFileSync(join(repo, 'src/billing.js'), 'export function computeInvoiceTotal(x) { return x * 2; }\n');
    await buildGraph(repo);
    for (const run of [handleCodexTurn0, handleAgyPreInvocation]) {
        let probes = 0;
        const opts = {
            captureStdout: true, sessionStore: new Map(),
            probeDrift() { probes++; return null; }, scheduleRefresh() {},
            envFlags: { exploreGuard: true, exploreEditStage1At: 2 },
        };
        const sid = run.name || 'local-edit';
        const ask = (prompt) => run({ conversationId: sid, session_id: sid, cwd: repo, workspacePaths: [repo], prompt }, opts);
        const prompt = 'Change count to 2 in billing.json.';
        for (let i = 0; i < 6; i++) assert.deepEqual(JSON.parse(await ask(prompt) || '{}'), {});
        assert.deepEqual(JSON.parse(await ask('What value is set in billing.json?') || '{}'), {});
        const state = opts.sessionStore.get(sid);
        assert.equal(probes, 0);
        assert.equal(state.preEditInvocations, 0);
        assert.deepEqual(state.editTargetFiles, []);
        assert.equal(state.workingSet?.focus, undefined);
        state.pendingAdvisory = 'Verify the previous edit';
        assert.match(await ask('Correct the wording in README.md.'), /Verify the previous edit/);
        assert.equal(state.pendingAdvisory, null);
        state.pendingBlastRadius = 'Check the prior change in the config loader';
        assert.match(await ask('Correct the wording in README.md.'), /Check the prior change/);
        assert.equal(state.pendingBlastRadius, null);
        assert.deepEqual(JSON.parse(await ask('Correct the wording in README.md.') || '{}'), {});
        assert.equal(probes, 0, 'queued warnings alone should not start a graph refresh');
        for (const task of ['Update billing.json and its consumers.', 'Migrate billing.json to the new schema.',
            'Change billing.json and limits.json.', 'Update billing.json and src/billing.js.']) {
            const before = probes;
            await ask(task);
            assert.ok(probes > before, task);
        }
        assert.match(await ask('Go with your recommendation and fix computeInvoiceTotal in src/billing.js.'), /computeInvoiceTotal/);
        assert.equal(state.localDocumentTask, false);
    }
});

test('working-set output prioritizes unresolved checks and bounds multibyte identifiers', () => {
    const state = { pendingContractChecks: [{ file: 'src/caller.js' }] };
    recordWorkingSetEdit(state, 'src/' + '界'.repeat(400));
    const out = formatWorkingSetAnchor(state);
    assert.ok(Buffer.byteLength(out) <= 550);
    assert.match(out, /verify: src\/caller.js/);
    assert.doesNotMatch(out, /�/);
});

test('apply_patch follows moves with spaces and CRLF once per path', () => {
    const patch = ['*** Begin Patch', '*** Update File: old file.js', '*** Move to: new file.js',
        '+*** Move to: ignored.js', '*** Update File: new file.js', '*** End Patch'].join('\r\n');
    assert.deepEqual(editedFilePaths({ tool_input: { patch } }, process.cwd()),
        ['old file.js', 'new file.js'].map((path) => join(process.cwd(), path)));
});

test('pending notices keep late diagnostics ahead of long caller summaries', () => {
    const state = emptyAgySession();
    for (let i = 0; i < 60; i++) {
        appendPendingAdvisory(state, '[plexer] post-edit impact for ' + i + '.js:\n • calls ← ' + '名'.repeat(120));
    }
    appendPendingAdvisory(state, '[plexer] syntax guard: broken.js:L1');
    appendPendingAdvisory(state, '⚠ contract break: subtotal');
    appendPendingAdvisory(state, '[plexer lsp] src/billing.js:1 type mismatch');
    assert.ok(Buffer.byteLength(state.pendingAdvisory) <= 3200);
    assert.match(state.pendingAdvisory, /syntax guard: broken/);
    assert.match(state.pendingAdvisory, /contract break: subtotal/);
    assert.match(state.pendingAdvisory, /type mismatch/);
    assert.equal(state.pendingAdvisory.match(/notices omitted/g)?.length, 1);
});

test('one edit shares a graph snapshot between symbol tracking and contract checks', async (t) => {
    const repo = fixture(t);
    const rel = 'src/billing.js';
    const file = join(repo, rel);
    writeFileSync(file, 'export function subtotal(x) { return x * 2; }\n');
    await buildGraph(repo);
    const sessionStore = new Map();
    let loads = 0;
    const graph = { nodes: [{ id: 'subtotal', kind: 'function', name: 'subtotal', path: rel, span: 'L1-L1' }], edges: [] };
    await handleCodexPostTool({
        cwd: repo, session_id: 'one-edit', tool_name: 'Edit',
        tool_input: { file_path: file, old_string: 'return x;', new_string: 'return x * 2;', start_line: 1 },
    }, { captureStdout: true, sessionStore, getGraph() { loads++; return graph; } });
    assert.equal(loads, 1);
    assert.deepEqual(sessionStore.get('one-edit').workingSet.symbols, ['subtotal']);
});

test('Codex checks every patched file even after the reply reaches its byte cap', async (t) => {
    const repo = fixture(t);
    const files = Array.from({ length: 20 }, (_, i) => 'src/file' + i + '.js');
    for (const file of files) writeFileSync(join(repo, file), 'export const x = 1;\n');
    await buildGraph(repo);
    const patch = files.map((file) => '*** Update File: ' + file).join('\n');
    const notified = new Set();
    const lspPool = {
        notifyFileChanged(_repo, file) { notified.add(file); return { warm: true }; },
        getCachedDiagnostics(_repo, file) {
            return { warm: true, diagnostics: [{ file, line: 1, severity: 'error', code: 'TS2322', message: '界'.repeat(100) }] };
        },
    };
    const out = await handleCodexPostTool({ cwd: repo, session_id: 'codex-patch', tool_name: 'apply_patch', tool_input: { input: patch } },
        { sessionStore: new Map(), captureStdout: true, lspPool });
    assert.deepEqual([...notified], files);
    const text = JSON.parse(out).hookSpecificOutput.additionalContext;
    assert.match(text, /TS2322/);
    assert.match(text, /notices omitted/);
    assert.ok(Buffer.byteLength(text) <= 3200);
});
