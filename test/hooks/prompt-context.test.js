import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildGraph } from '../../src/graph/build.js';
import { handleAgyPreInvocation } from '../../src/hooks/engine/turn0.js';
import { queryPromptContext } from '../../src/hooks/prompt/pin.js';
import { checkoutFixture, writeFiles } from '../helpers/fixture.js';
import { makeTrackedTempDir } from '../helpers/git-fixture.js';

const KINDS = ['validator', 'normalizer', 'formatter', 'mapper', 'serializer', 'filter', 'scorer', 'partitioner', 'codec', 'sampler', 'projector', 'accumulator'];

/** Twelve small modules and an index per service, so the relevant files are a few among many. */
const unrelatedModules = (services) => Object.fromEntries(services.flatMap((service) => {
    const name = (kind) => `${service}${kind[0].toUpperCase()}${kind.slice(1)}`;
    return [
        [`services/${service}/index.js`, KINDS.map((kind) => `export { ${name(kind)} } from "./${kind}.js";\n`).join('')],
        ...KINDS.map((kind) => [`services/${service}/${kind}.js`, `export function ${name(kind)}(record, opts = {}) {
    const value = Number(record?.value ?? 0) + Number(opts.weight ?? 1);
    return { service: "${service}", stage: "${kind}", computed: Math.round(value * 100) / 100 };
}
`]),
    ];
}));

/** The hook's raw answer to the first prompt of a session. */
async function answer(t, fixture, prompt, services = []) {
    const root = checkoutFixture(t, `prompt-context/${fixture}`);
    writeFiles(root, unrelatedModules(services));
    await buildGraph(root);
    return handleAgyPreInvocation(
        { conversationId: fixture, workspacePaths: [root], prompt },
        { captureStdout: true, sessionStore: new Map() },
    );
}

describe('a prompt that describes two symptoms gets both faulty files', () => {
    const cases = [
        {
            fixture: 'telemetry',
            services: ['ingest', 'enrich', 'route', 'quota', 'rollup', 'alert', 'archive', 'audit', 'dispatch', 'ledger'],
            files: ['services/rollup/window.js', 'services/quota/enforcer.js'],
            prompt: 'In this repository, telemetry pipeline runs exhibit two defects under counter resets and exact burst limits: (1) when a monotonic counter wraps below its previous sample within a rollup window, the aggregated delta becomes negative instead of counting from the reset value, and (2) requests whose cost equals the exact remaining burst allowance are incorrectly rejected as over-quota. Diagnose the root causes across the pipeline and fix both defects so all checks pass.',
        },
        {
            fixture: 'shipping',
            services: ['cart', 'pricing', 'inventory', 'allocation', 'shipping', 'customs', 'carrier', 'notify', 'returns', 'settlement'],
            files: ['services/shipping/tariffs.js', 'services/settlement/reconciler.js'],
            prompt: 'In this repository, fulfillment orchestration fails two billing invariants: (1) orders with only zero-weight digital items produce NaN settlement totals instead of cleanly charging their base item amounts, and (2) hazardous parcel shipments have the hazard multiplier mistakenly applied to the flat handling fee rather than only to the base zone rate before adding handling. Diagnose the root causes and fix both defects.',
        },
    ];
    for (const { fixture, services, files, prompt } of cases) {
        test(fixture, async (t) => {
            const out = await answer(t, fixture, prompt, services);
            for (const path of files) assert.ok(out.includes(path), `${path} in ${out}`);
        });
    }
});

describe('a prompt that names code gets it as the first target', () => {
    const cases = [
        {
            fixture: 'ledger',
            first: 'parseReconcileArgs · function: src/cli/reconcile.js',
            prompt: 'Update `parseReconcileArgs` and `reconcileLedger` so a non-empty `--region <code>` flag is required, and update unit tests accordingly.',
        },
        {
            fixture: 'cache',
            first: 'LayeredCache · class: src/cache/store.js',
            prompt: 'Add namespace-scoped invalidation via `invalidateNamespace(prefix)` to `LayeredCache` so all keys matching `<prefix>:` are evicted and counted in `stats.invalidations`. Update unit tests.',
        },
    ];
    for (const { fixture, first, prompt } of cases) {
        test(fixture, async (t) => {
            const out = await answer(t, fixture, prompt);
            assert.ok(out.includes(`1. ${first}`), out);
        });
    }
});

describe('a prompt for a small edit to a named non-code file adds nothing', () => {
    const cases = [
        ['config-only', 'Update `config/service.json` to set `requestTimeoutMs` to `15000` and `maxIdleConnections` to `24`. Leave all other fields and files unchanged.'],
        ['readme-only', 'Fix the typo `occured` -> `occurred` and `seperate` -> `separate` in `README.md`. Do not modify any code files.'],
    ];
    for (const [fixture, prompt] of cases) {
        test(fixture, async (t) => assert.equal((await answer(t, fixture, prompt)).trim(), '{}'));
    }
});

test('an edit lists a function once when a function nested in it matches too', async (t) => {
    const root = makeTrackedTempDir(t);
    writeFiles(root, {
        'src/parcel.js': `export function weighParcel(parcel) {
    const total = parcel.items.length;
    function roundParcelWeight(weight) {
        return Math.round(weight * 10) / 10;
    }
    return roundParcelWeight(total * parcel.unit);
}
`,
        ...Object.fromEntries(['label', 'route', 'invoice', 'manifest'].map((name) => [`src/${name}.js`, `export function ${name}Parcel(parcel) {
    return { ${name}: parcel.weight };
}
`])),
    });
    await buildGraph(root);
    const pointers = queryPromptContext(root, 'fix the parcel weight so it rounds up to the next full unit').hits.map((hit) => hit.pointer);
    assert.equal(pointers.filter((pointer) => pointer === 'src/parcel.js:L1-L7').length, 1, pointers.join('\n'));
    assert.equal(new Set(pointers).size, 4, 'the next place takes the free slot');
});
