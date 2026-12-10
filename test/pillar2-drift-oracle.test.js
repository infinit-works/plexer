import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildGraph } from '../src/graph/build.js';
import { loadGraphCached } from '../src/context/graph-store.js';
import { contextDirFor } from '../src/util/paths.js';
import {
    createSpeculativeOracle,
    detectBreakingContracts,
    extractExportedSymbols,
    formatContractBreaks,
} from '../src/blast/contract-oracle.js';
import { buildPostEditGuardAdvisory } from '../src/hooks/engine/post-tool.js';
import { emptyAgySession } from '../src/hooks/session.js';

function makeTempRepo(prefix = 'plexer-p2-oracle-') {
    return mkdtempSync(join(tmpdir(), prefix));
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

describe('Pillar 2: Zero-FP Breaking-Contract Oracle', () => {
    it('detects removed exported function backed by verified live caller and import with exact file:L#', async () => {
        const repo = makeTempRepo();
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const before = [
                'export function computeTax(amount) {',
                '  return amount * 0.08;',
                '}',
                'export function keepAlive(x) {',
                '  return x;',
                '}',
                '',
            ].join('\n');
            const callerA = [
                'import { computeTax, keepAlive } from "./tax.js";',
                'export function checkout(total) {',
                '  return keepAlive(total) + computeTax(total);',
                '}',
                '',
            ].join('\n');
            const callerB = [
                'import { computeTax } from "./tax.js";',
                'export const taxFn = computeTax;',
                '',
            ].join('\n');
            const callerImportOnly = [
                'import { computeTax } from "./tax.js";',
                'export const ok = 1;',
                '',
            ].join('\n');
            writeFileSync(join(repo, 'src', 'tax.js'), before);
            writeFileSync(join(repo, 'src', 'checkout.js'), callerA);
            writeFileSync(join(repo, 'src', 'rebind.js'), callerB);
            writeFileSync(join(repo, 'src', 'import-only.js'), callerImportOnly);
            await buildGraph(repo);
            const graph = loadGraphCached(contextDirFor(repo));

            const after = [
                'export function keepAlive(x) {',
                '  return x;',
                '}',
                '',
            ].join('\n');

            const findings = detectBreakingContracts(repo, 'src/tax.js', before, after, graph);
            assert.equal(findings.length, 1);
            assert.equal(findings[0].kind, 'removed_export');
            assert.equal(findings[0].symbol, 'computeTax');
            assert.ok(
                findings[0].callers.some((c) => c.file === 'src/checkout.js' && (c.line === 3 || c.line === 1)),
                `expected src/checkout.js caller, got ${JSON.stringify(findings[0].callers)}`,
            );
            assert.ok(
                findings[0].callers.some((c) => c.file === 'src/rebind.js' && (c.line === 2 || c.line === 1)),
                `expected src/rebind.js caller, got ${JSON.stringify(findings[0].callers)}`,
            );
            assert.ok(
                findings[0].callers.some((c) => c.file === 'src/import-only.js' && c.line === 1),
                `expected src/import-only.js:L1 import-only caller, got ${JSON.stringify(findings[0].callers)}`,
            );

            const formatted = formatContractBreaks(findings, { maxBytes: 420 });
            assert.ok(formatted, 'expected formatted contract break');
            assert.ok(formatted.startsWith('⚠ contract break: computeTax (removed export) -> '));
            assert.ok(formatted.includes('src/checkout.js:L'));
            assert.ok(Buffer.byteLength(formatted, 'utf8') <= 420);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('detects required parameter arity increase on exported functions, arrows, and aliased imports', async () => {
        const repo = makeTempRepo();
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const before = 'export function foo(a) {\n  return a * 2;\n}\nexport const scale = (x) => x * 10;\n';
            const caller = [
                'import { foo, scale as mult } from "./mod.js";',
                'export function run() {',
                '  const ok = foo(1, 2);',
                '  const bad = foo(1);',
                '  const scaled = mult(5);',
                '  return ok + bad + scaled;',
                '}',
                '',
            ].join('\n');
            writeFileSync(join(repo, 'src', 'mod.js'), before);
            writeFileSync(join(repo, 'src', 'app.js'), caller);
            await buildGraph(repo);
            const graph = loadGraphCached(contextDirFor(repo));

            const after = 'export function foo(a, b) {\n  return a * b;\n}\nexport const scale = (x, factor) => x * factor;\n';
            const findings = detectBreakingContracts(repo, 'src/mod.js', before, after, graph);
            assert.equal(findings.length, 2);
            const fooF = findings.find((f) => f.symbol === 'foo');
            const scaleF = findings.find((f) => f.symbol === 'scale');
            assert.equal(fooF?.kind, 'arity_break');
            assert.equal(fooF?.beforeMinArgs, 1);
            assert.equal(fooF?.afterMinArgs, 2);
            assert.deepEqual(fooF?.callers, [
                { file: 'src/app.js', line: 4, observedArgs: 1, requiredArgs: 2 },
            ]);
            assert.equal(scaleF?.kind, 'arity_break');
            assert.deepEqual(scaleF?.callers, [
                { file: 'src/app.js', line: 5, observedArgs: 1, requiredArgs: 2 },
            ]);

            const formatted = formatContractBreaks(findings);
            assert.ok(formatted.includes('⚠ contract break: foo (needs 2 args, got 1) -> src/app.js:L4'));
            assert.ok(formatted.includes('⚠ contract break: scale (needs 2 args, got 1) -> src/app.js:L5'));
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('Zero-FP: adding optional/default params or rest params emits 0 findings', async () => {
        const repo = makeTempRepo();
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const beforeTs = 'export function calc(a: number): number {\n  return a;\n}\n';
            const callerTs = [
                'import { calc } from "./calc.ts";',
                'export function main() {',
                '  return calc(42);',
                '}',
                '',
            ].join('\n');
            writeFileSync(join(repo, 'src', 'calc.ts'), beforeTs);
            writeFileSync(join(repo, 'src', 'main.ts'), callerTs);
            await buildGraph(repo);
            const graph = loadGraphCached(contextDirFor(repo));

            // 1. Default param
            const afterDefault = 'export function calc(a: number, b = 2): number {\n  return a + b;\n}\n';
            assert.deepEqual(detectBreakingContracts(repo, 'src/calc.ts', beforeTs, afterDefault, graph), []);

            // 2. TypeScript optional param
            const afterOpt = 'export function calc(a: number, b?: number): number {\n  return a + (b ?? 0);\n}\n';
            assert.deepEqual(detectBreakingContracts(repo, 'src/calc.ts', beforeTs, afterOpt, graph), []);

            // 3. Rest param
            const afterRest = 'export function calc(a: number, ...rest: number[]): number {\n  return a + rest.length;\n}\n';
            assert.deepEqual(detectBreakingContracts(repo, 'src/calc.ts', beforeTs, afterRest, graph), []);

            // 4. Comment/whitespace-only edit
            const afterComment = '// doc comment\nexport function calc(a: number): number {\n  return a;\n}\n';
            assert.deepEqual(detectBreakingContracts(repo, 'src/calc.ts', beforeTs, afterComment, graph), []);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('Zero-FP: ignores spread calls, .apply(), callback refs without parens, and multiline calls', async () => {
        const repo = makeTempRepo();
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const before = 'export function foo(a) {\n  return a;\n}\n';
            const caller = [
                'import { foo } from "./foo.js";',
                'export function safeCallers(args, items) {',
                '  const r1 = foo(...args);',
                '  const r2 = items.map(foo);',
                '  const r3 = foo.apply(null, args);',
                '  const r4 = foo(',
                '    1,',
                '    2',
                '  );',
                '  const r5 = "foo(1)";',
                '  return [r1, r2, r3, r4, r5];',
                '}',
                '',
            ].join('\n');
            writeFileSync(join(repo, 'src', 'foo.js'), before);
            writeFileSync(join(repo, 'src', 'caller.js'), caller);
            await buildGraph(repo);
            const graph = loadGraphCached(contextDirFor(repo));

            const after = 'export function foo(a, b) {\n  return a + b;\n}\n';
            const findings = detectBreakingContracts(repo, 'src/foo.js', before, after, graph);
            assert.deepEqual(findings, [], `expected 0 findings on spread/callback/apply/multiline calls, got ${JSON.stringify(findings)}`);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('Zero-FP: changing or removing an unexported internal helper emits 0 findings', async () => {
        const repo = makeTempRepo();
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const before = [
                'function helper(a) {',
                '  return a + 1;',
                '}',
                'export function api(x) {',
                '  return helper(x);',
                '}',
                '',
            ].join('\n');
            const caller = 'import { api } from "./lib.js";\nexport const out = api(1);\n';
            writeFileSync(join(repo, 'src', 'lib.js'), before);
            writeFileSync(join(repo, 'src', 'use.js'), caller);
            await buildGraph(repo);
            const graph = loadGraphCached(contextDirFor(repo));

            // Remove internal helper + change its arity
            const afterRemoved = 'export function api(x) {\n  return x + 1;\n}\n';
            const afterArity = 'function helper(a, b) {\n  return a + b;\n}\nexport function api(x) {\n  return helper(x, 1);\n}\n';
            assert.deepEqual(detectBreakingContracts(repo, 'src/lib.js', before, afterRemoved, graph), []);
            assert.deepEqual(detectBreakingContracts(repo, 'src/lib.js', before, afterArity, graph), []);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('parses polyglot exported signatures cleanly (Python, Go, Rust, Luau, TS generics)', () => {
        const py = extractExportedSymbols('def _priv(x):\n  pass\ndef pub(a, b=1, *args, **kwargs):\n  return a\n', 'mod.py');
        assert.equal(py.has('_priv'), false);
        assert.equal(py.get('pub')?.minRequiredArgs, 1);
        assert.equal(py.get('pub')?.hasRest, true);

        const go = extractExportedSymbols('func helper(x int) {}\nfunc Compute(a, b int, opts ...string) int { return a + b }\n', 'calc.go');
        assert.equal(go.has('helper'), false);
        assert.equal(go.get('Compute')?.minRequiredArgs, 2);
        assert.equal(go.get('Compute')?.hasRest, true);

        const rs = extractExportedSymbols('fn priv(x: i32) {}\npub fn run<T>(a: T, b: usize) -> usize { b }\n', 'lib.rs');
        assert.equal(rs.has('priv'), false);
        assert.equal(rs.get('run')?.minRequiredArgs, 2);

        const luau = extractExportedSymbols('local M = {}\nfunction M.spawn(x: number, y: number?, ...)\nend\nreturn M\n', 'mod.luau');
        assert.equal(luau.get('spawn')?.minRequiredArgs, 1);
        assert.equal(luau.get('spawn')?.hasRest, true);

        const ts = extractExportedSymbols('export const mapFn = <T extends Map<string, number>>(items: T, cb: (x: number, y: number) => void, flag?: boolean) => items;\n', 'util.ts');
        assert.equal(ts.get('mapFn')?.minRequiredArgs, 2);
        assert.equal(ts.get('mapFn')?.hasRest, false);
    });
});

describe('Pillar 2: Speculative RAM Pre-Warm Oracle', () => {
    it('supports debounced warm, cache hits on matching editGen/graphRev, instant miss on invalidate/bump, monotonic discard, LRU eviction, and clean clear()', async () => {
        let computeCalls = 0;
        let slowResolve = null;

        const oracle = createSpeculativeOracle({
            maxRepos: 2,
            debounceMs: 15,
            computeFn: async (absRoot, editGen, graphRev) => {
                computeCalls++;
                if (absRoot.endsWith('repo-slow') && editGen === 1) {
                    await new Promise((r) => { slowResolve = r; });
                }
                return {
                    blastSummary: `blast:${editGen}`,
                    coupledTests: [`test/${editGen}.test.js`],
                    healthAlerts: [],
                    tag: `${absRoot}:${editGen}:${graphRev}`,
                };
            },
        });

        try {
            const r1 = join(tmpdir(), 'plexer-spec-repo-1');
            const r2 = join(tmpdir(), 'plexer-spec-repo-2');
            const r3 = join(tmpdir(), 'plexer-spec-repo-3');
            const rSlow = join(tmpdir(), 'plexer-spec-repo-slow');

            // Debounce coalesces rapid calls for the same repo
            oracle.scheduleWarm(r1, 1, 'rev-a');
            oracle.scheduleWarm(r1, 2, 'rev-a');
            await sleep(50);

            assert.equal(computeCalls, 1, 'rapid scheduleWarm calls should debounce to 1 compute');
            // Miss on stale editGen=1, miss on wrong graphRev
            assert.equal(oracle.getCached(r1, 1, 'rev-a'), null);
            assert.equal(oracle.getCached(r1, 2, 'rev-b'), null);
            // Hit on matching editGen=2 and graphRev='rev-a'
            const hit = oracle.getCached(r1, 2, 'rev-a');
            assert.ok(hit);
            assert.equal(hit.editGen, 2);
            assert.equal(hit.graphRev, 'rev-a');
            assert.equal(hit.blastSummary, 'blast:2');
            assert.deepEqual(hit.coupledTests, ['test/2.test.js']);
            assert.equal(typeof hit.computedAt, 'number');

            // Invalidate forces instant miss
            oracle.invalidate(r1);
            assert.equal(oracle.getCached(r1, 2, 'rev-a'), null);

            // Monotonic guard: editGen advances while slow compute for gen=1 is mid-flight
            oracle.scheduleWarm(rSlow, 1, 'rev-1');
            await sleep(40);
            assert.equal(typeof slowResolve, 'function', 'slow compute for editGen=1 should be in-flight');

            // Advance editGen to 2 BEFORE gen=1 finishes
            oracle.scheduleWarm(rSlow, 2, 'rev-2');
            await sleep(50);

            // Now resolve stale gen=1 -> must be discarded without overwriting gen=2!
            slowResolve();
            await sleep(20);
            assert.equal(oracle.getCached(rSlow, 1, 'rev-1'), null, 'stale gen=1 must be discarded');
            const fresh = oracle.getCached(rSlow, 2, 'rev-2');
            assert.ok(fresh, 'gen=2 entry must remain cached');
            assert.equal(fresh.blastSummary, 'blast:2');
            assert.ok(oracle.getStats().staleDiscards >= 1, 'staleDiscards counter must increment');

            // LRU eviction beyond maxRepos=2: rSlow is in cache; add r2 and r3 -> rSlow or r2 evicted
            oracle.scheduleWarm(r2, 1, 'rev-1');
            await sleep(40);
            // Touch rSlow so rSlow becomes MRU and r2 becomes LRU
            assert.ok(oracle.getCached(rSlow, 2, 'rev-2'));
            oracle.scheduleWarm(r3, 1, 'rev-1');
            await sleep(40);

            assert.equal(oracle.getStats().cachedRepos, 2, 'cache must respect maxRepos LRU cap');
            assert.equal(oracle.getCached(r2, 1, 'rev-1'), null, 'LRU repo r2 must be evicted');
            assert.ok(oracle.getCached(rSlow, 2, 'rev-2'), 'MRU repo rSlow must stay cached');
            assert.ok(oracle.getCached(r3, 1, 'rev-1'), 'newest repo r3 must stay cached');

            // Schedule a pending warm and call clear() before debounce fires -> timer cleanly cancelled
            const callsBeforeClear = computeCalls;
            oracle.scheduleWarm(r1, 5, 'rev-x');
            oracle.clear();
            await sleep(40);
            assert.equal(computeCalls, callsBeforeClear, 'clear() must cancel pending timers');
            assert.equal(oracle.getStats().cachedRepos, 0);
        } finally {
            oracle.clear();
        }
    });
});

describe('Pillar 2: PostToolUse buildPostEditGuardAdvisory integration', () => {
    it('surfaces ⚠ contract break on removed export & arity break, and emits no contract break on safe edits', async () => {
        const repo = makeTempRepo('plexer-p2-posttool-');
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const billingPath = join(repo, 'src', 'billing.js');
            const checkoutPath = join(repo, 'src', 'checkout.js');

            const initialBilling = [
                'export function computeTotal(price) {',
                '  return price * 1.1;',
                '}',
                'export function formatPrice(val) {',
                '  return `$${val.toFixed(2)}`;',
                '}',
                '',
            ].join('\n');
            const checkoutSrc = [
                'import { computeTotal, formatPrice } from "./billing.js";',
                'export function runCheckout(p) {',
                '  const total = computeTotal(p);',
                '  return formatPrice(total);',
                '}',
                '',
            ].join('\n');

            writeFileSync(billingPath, initialBilling);
            writeFileSync(checkoutPath, checkoutSrc);
            await buildGraph(repo);
            const graph = loadGraphCached(contextDirFor(repo));

            // 1. Safe edit (body tweak + optional param) -> 0 contractBreaks, no ⚠ contract break:
            const safeBilling = initialBilling.replace('computeTotal(price)', 'computeTotal(price, tax = 0.1)');
            writeFileSync(billingPath, safeBilling);
            const safeRes = buildPostEditGuardAdvisory(
                repo,
                billingPath,
                'src/billing.js',
                emptyAgySession(),
                { old_string: 'export function computeTotal(price) {', new_string: 'export function computeTotal(price, tax = 0.1) {' },
                { getGraph: () => graph, warmContracts: false },
            );
            assert.deepEqual(safeRes.contractBreaks, []);
            assert.equal((safeRes.advisory || '').includes('⚠ contract break:'), false);

            // 2. Breaking arity edit (adding required 2nd param) -> surfaces ⚠ contract break:
            const arityBilling = initialBilling.replace('computeTotal(price)', 'computeTotal(price, taxRate)');
            writeFileSync(billingPath, arityBilling);
            const arityRes = buildPostEditGuardAdvisory(
                repo,
                billingPath,
                'src/billing.js',
                emptyAgySession(),
                { old_string: 'export function computeTotal(price) {', new_string: 'export function computeTotal(price, taxRate) {' },
                { getGraph: () => graph, warmContracts: false },
            );
            assert.equal(arityRes.contractBreaks.length, 1);
            assert.equal(arityRes.contractBreaks[0].kind, 'arity_break');
            assert.ok(arityRes.advisory?.includes('⚠ contract break: computeTotal'), `expected contract break in advisory:\n${arityRes.advisory}`);
            assert.ok(arityRes.advisory?.includes('src/checkout.js:L3'), `expected caller line in advisory:\n${arityRes.advisory}`);
            assert.ok(Buffer.byteLength(arityRes.advisory, 'utf8') <= 780);

            // 3. Removing an exported function (pure deletion chunk with new_string: '') -> surfaces ⚠ contract break:
            const removedBilling = [
                'export function computeTotal(price) {',
                '  return price * 1.1;',
                '}',
                '',
            ].join('\n');
            writeFileSync(billingPath, removedBilling);
            const removedRes = buildPostEditGuardAdvisory(
                repo,
                billingPath,
                'src/billing.js',
                emptyAgySession(),
                { old_string: 'export function formatPrice(val) {\n  return `$${val.toFixed(2)}`;\n}\n', new_string: '' },
                { getGraph: () => graph, warmContracts: false },
            );
            assert.equal(removedRes.contractBreaks.length, 1);
            assert.equal(removedRes.contractBreaks[0].kind, 'removed_export');
            assert.equal(removedRes.contractBreaks[0].symbol, 'formatPrice');
            assert.ok(removedRes.advisory?.includes('⚠ contract break: formatPrice (removed export)'), `expected removed_export warning:\n${removedRes.advisory}`);
            assert.ok(removedRes.advisory?.includes('src/checkout.js:L'), `expected caller file:L#:\n${removedRes.advisory}`);
            assert.ok(Buffer.byteLength(removedRes.advisory, 'utf8') <= 780);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
