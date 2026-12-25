import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { computeGuardedReadDelta, recordReadSnapshot } from '../../src/ask/read-delta.js';
import { formatReadSpans, readSpans } from '../../src/ask/read-spans.js';
import { loadGraphCached } from '../../src/context/graph-store.js';
import { contextDirFor } from '../../src/context/node-file.js';
import { buildGraph } from '../../src/graph/build.js';
import { compileTaskPack, formatTaskPack } from '../../src/graph/pack.js';
import { formatTraceText, traceExecutionFlow } from '../../src/graph/trace.js';
import { federateAsk, federateCallers, federateRead, writeWorkspace } from '../../src/workspace/workspace.js';
import { writeFiles } from '../helpers/fixture.js';
import { CLI_PATH, initGitCommit, makeTrackedTempDir } from '../helpers/git-fixture.js';

test('a chain of calls through six files', async (t) => {
    const root = makeTrackedTempDir(t);
    const chain = ['handleRoute', 'dispatchOrder', 'executeOrder', 'enqueueOrder', 'processOrder', 'commitOrder'];
    writeFiles(root, Object.fromEntries(chain.map((name, i) => {
        const next = chain[i + 1];
        const body = next ? `return ${next}(order);` : 'return { committed: true, order };';
        return [`src/step${i}/${name}.js`, `${next ? `import { ${next} } from "../step${i + 1}/${next}.js";\n` : ''}export function ${name}(order) {\n    ${body}\n}\n`];
    })));
    writeFiles(root, { 'test/order.test.js': 'import { commitOrder } from "../src/step5/commitOrder.js";\ncommitOrder({});\n' });
    await buildGraph(root);
    const graph = loadGraphCached(contextDirFor(root));

    await t.test('trace follows it to the end', () => {
        const trace = traceExecutionFlow(graph, 'handleRoute', { direction: 'down', depth: 6 });
        const text = formatTraceText(trace);
        for (const name of chain) assert.ok(text.includes(name), `${name} in ${text}`);
        assert.ok(text.includes('src/step5/commitOrder.js'), text);
    });
    await t.test('a task pack names the caller and the test of its target and keeps to its byte budget', () => {
        const pack = formatTaskPack(compileTaskPack(root, 'commitOrder', { budgetBytes: 4000, graph }));
        assert.ok(pack.includes('processOrder'), pack);
        assert.ok(pack.includes('test/order.test.js'), pack);
        assert.ok(Buffer.byteLength(pack) <= 4000);
    });
});

test('a workspace of JavaScript, Python and Luau repositories that define the same name', async (t) => {
    const root = makeTrackedTempDir(t);
    const repos = {
        'gateway-js': {
            'src/nonce.js': 'export function mintNonce(id) {\n    return `${id}:gw`;\n}\n',
            'src/handler.js': 'import { mintNonce } from "./nonce.js";\nexport function openChannel(req) {\n    return mintNonce(req.id);\n}\n',
        },
        'risk-py': {
            'src/nonce.py': 'def mintNonce(id):\n    return f"{id}:risk"\n',
            'src/evaluator.py': 'from nonce import mintNonce\n\ndef evaluate_risk(id):\n    return mintNonce(id)\n',
        },
        'hud-luau': {
            'src/nonce.luau': 'local Nonce = {}\nfunction Nonce.mintNonce(id: string): string\n    return id .. ":hud"\nend\nreturn Nonce\n',
            'src/panel.luau': 'local Nonce = require("./nonce")\nlocal Panel = {}\nfunction Panel.render(id: string): string\n    return Nonce.mintNonce(id)\nend\nreturn Panel\n',
        },
    };
    const names = Object.keys(repos).sort();
    for (const name of names) {
        writeFiles(join(root, name), repos[name]);
        initGitCommit(join(root, name));
        await buildGraph(join(root, name));
    }
    writeWorkspace(root, { version: 1, children: names });
    const reposOf = (paths) => [...new Set(paths.map((path) => path.split('/')[0]))].sort();
    const cli = (...args) => execFileSync(process.execPath, [CLI_PATH, ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe' });

    await t.test('ask finds it in every repository', () => {
        const { hits } = federateAsk(root, undefined, 'mintNonce', { limit: 12 });
        assert.deepEqual(reposOf(hits.map((hit) => hit.pointer)), names);
    });
    await t.test('read returns the source from every repository', () => {
        const { blocks } = federateRead(root, undefined, ['gateway-js/src/nonce.js', 'risk-py/src/nonce.py', 'hud-luau/src/nonce.luau'].map((path) => `${path}:mintNonce`));
        assert.deepEqual(blocks.filter((block) => block.error), []);
        assert.deepEqual(reposOf(blocks.map((block) => block.file)), names);
    });
    await t.test('callers finds the call in every repository', () => {
        const { text } = federateCallers(root, undefined, 'mintNonce');
        for (const caller of ['openChannel', 'evaluate_risk', 'render']) assert.ok(text.includes(caller), `${caller} in ${text}`);
    });
    await t.test('trace from the workspace root finds the caller in every repository', () => {
        const { matches } = JSON.parse(cli('trace', 'mintNonce', '--json'));
        const callers = matches.map(({ repo, upstream }) => [repo, upstream[0]?.steps[0].name]).sort();
        assert.deepEqual(callers, [['gateway-js', 'openChannel'], ['hud-luau', 'render'], ['risk-py', 'evaluate_risk']]);
    });
    await t.test('blast reports the repository with an uncommitted change', () => {
        writeFiles(join(root, 'gateway-js'), { 'src/nonce.js': repos['gateway-js']['src/nonce.js'].replace(':gw', ':gw2') });
        const report = JSON.parse(cli('blast', '--diff', '--json'));
        assert.equal(report.workspace, true);
        assert.ok(report.repos.some(({ repo }) => repo === 'gateway-js'));
    });
});

describe('reading a file again after an edit', () => {
    const numbered = (count) => Array.from({ length: count }, (_, i) => `export const line${i + 1} = ${i + 1};`);

    test('shows only the change, edit after edit', async (t) => {
        const root = makeTrackedTempDir(t);
        const lines = numbered(1500);
        const save = () => writeFiles(root, { 'src/engine.js': `${lines.join('\n')}\n` });
        save();
        await buildGraph(root);
        const readSnapshots = new Map();
        const read = (sessionTurn) => formatReadSpans(readSpans(root, 'src/engine.js:L201-L500', { readSnapshots, sessionTurn, maxBytes: 128_000 }));
        const whole = read(1);
        assert.match(whole, /line201 = 201;[\s\S]*line500 = 500;/);
        for (let turn = 2; turn <= 10; turn++) {
            const at = 220 + (turn - 2) * 25;
            lines[at] = `export const edited${turn} = true;`;
            if (turn % 3 === 0) lines.splice(at + 1, 0, `// added in turn ${turn}`);
            save();
            const out = read(turn);
            assert.ok(out.includes(`edited${turn} = true`), out);
            if (turn % 3 === 0) assert.ok(out.includes(`added in turn ${turn}`), out);
            assert.ok(!out.includes('line201 = 201;'), 'unchanged lines are not repeated');
        }
    });

    test('shows the whole range when a deletion moved unread lines into it', () => {
        const before = numbered(400);
        const snapshots = new Map();
        recordReadSnapshot(snapshots, 'a.js', { lines: before, turn: 1, start: 1, end: 200 });
        const after = before.toSpliced(49, 10);
        assert.equal(computeGuardedReadDelta(snapshots.get('a.js'), after, 1, 200, 2), null);
        assert.ok(computeGuardedReadDelta(snapshots.get('a.js'), after, 1, 190, 2));
    });
});
