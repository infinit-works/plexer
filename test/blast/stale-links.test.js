import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { loadGraphCached } from '../../src/context/graph-store.js';
import { buildGraph } from '../../src/graph/build.js';
import { dispatchHostEvent } from '../../src/hooks/dispatch.js';
import { collectCoupledArtifacts } from '../../src/hooks/engine/drift-links.js';
import { contextDirFor } from '../../src/util/paths.js';
import { patchStats } from '../../src/util/state.js';

const CLI = 'export function main(argv) {\n    const strict = argv.includes("--strict-audit");\n    return strict;\n}\n';
const OLD_FLAG = '"--strict-audit"', NEW_FLAG = '"--strict-mode"';
const README = '# Checker\n\n## Usage\n\nRun `node scripts/check.js --strict-audit` before a release.\n';
const workflow = (command) => `name: CI\non: [push]\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${command}\n`;
const PLAIN = workflow('node scripts/check.js'), STRICT = workflow('node scripts/check.js --strict-audit');

const PRICE = 'function round(base) {\n    return base;\n}\nexport function cost(base) {\n    return round(base);\n}\n';
const BUYER = 'import { cost } from "./price.js";\nconsole.log(cost(2));\n';

const ROUTES = 'export function register(app) {\n    app.post("/api/orders", (req, res) => res.json({}));\n}\n';
const client = (path) => `import axios from "axios";\nexport function create(body) {\n    return axios.post("${path}", body);\n}\n`;
const OPENAPI = 'openapi: 3.0.0\npaths:\n  /api/orders:\n    post:\n      summary: Create order\n';

async function makeRepo(t, files, { commit = false } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'plexer-known-bugs-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    if (!commit) mkdirSync(join(root, '.git'));
    for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
    }
    if (commit) {
        const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'ignore' });
        git('init', '-q');
        git('add', '-A');
        git('commit', '-qm', 'start', '--no-gpg-sign');
    }
    await buildGraph(root, { quiet: true });

    const opts = { sessionStore: new Map(), captureStdout: true, warmContracts: false, envFlags: {} };
    const claude = { session_id: 'session', prompt_id: 'prompt-1', cwd: root, permission_mode: 'default' };
    const read = (file) => readFileSync(join(root, file), 'utf8');
    const change = (file, before, after, all) => {
        const text = read(file);
        assert.ok(text.includes(before), `${file} must contain ${before}`);
        writeFileSync(join(root, file), all ? text.replaceAll(before, () => after) : text.replace(before, () => after));
        return text;
    };
    const postTool = (toolName, toolInput, toolResponse) => {
        const out = dispatchHostEvent(toolName === 'Bash' ? 'post-tool-use' : 'post-edit', {
            ...claude, hook_event_name: 'PostToolUse', tool_name: toolName, tool_input: toolInput, tool_response: toolResponse,
        }, opts);
        patchStats(root, { dirty: false });
        return out.trim() ? JSON.parse(out).hookSpecificOutput.additionalContext : '';
    };
    return {
        root, opts,
        edit(file, before, after, { all = false } = {}) {
            const path = join(root, file), originalFile = change(file, before, after, all);
            return postTool('Edit', { file_path: path, old_string: before, new_string: after, replace_all: all }, {
                filePath: path, oldString: before, newString: after, originalFile, replaceAll: all,
            });
        },
        write(file, content) {
            const path = join(root, file), originalFile = read(file);
            writeFileSync(path, content);
            return postTool('Write', { file_path: path, content }, { type: 'update', filePath: path, content, originalFile });
        },
        sed(file, before, after) {
            change(file, before, after, false);
            return postTool('Bash', { command: `sed -i 's/${before}/${after}/' ${file}` }, { stdout: '', stderr: '', interrupted: false });
        },
        stop: (extra) => dispatchHostEvent('stop', { ...claude, hook_event_name: 'Stop', stop_hook_active: false, ...extra }, opts),
        agyEditAndStop(file, before, after) {
            change(file, before, after, false);
            const agy = { conversationId: 'conversation', workspacePaths: [root], cwd: root };
            const args = { Path: join(root, file), Edits: [{ Target: before, Replacement: after }] };
            dispatchHostEvent('agy-post-tool', { ...agy, toolCall: { name: 'edit_file', args } }, opts);
            patchStats(root, { dirty: false });
            return dispatchHostEvent('agy-stop', {
                ...agy, terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, continuationActive: false,
            }, opts);
        },
    };
}

describe('reports what an edit left stale', () => {
    test('a stale workflow is reported when it is the only one', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT });
        assert.equal(repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG), '⚠ stale: .github/workflows/d.yml:L7 still uses --strict-audit');
    });

    test('a single Edit that changes a signature is reported', async (t) => {
        const repo = await makeRepo(t, { 'price.js': PRICE, 'buyer.js': BUYER });
        assert.match(repo.edit('price.js', 'cost(base) {', 'cost(base, tax) {'), /contract break: cost .*buyer\.js:L2/);
    });

    test('a single Edit that renames an export is reported', async (t) => {
        const repo = await makeRepo(t, { 'price.js': PRICE, 'buyer.js': BUYER });
        assert.match(repo.edit('price.js', 'function cost', 'function price'), /contract break: cost .*buyer\.js:L2/);
    });

    test('Antigravity is asked to continue when a caller is still broken', async (t) => {
        const repo = await makeRepo(t, { 'price.js': PRICE, 'buyer.js': BUYER });
        const decision = JSON.parse(repo.agyEditAndStop('price.js', 'cost(base) {', 'cost(base, tax) {'));
        assert.equal(decision.decision, 'continue');
        assert.match(decision.reason, /buyer\.js:L2/);
    });

    for (const [file, text] of [['src/client.js', client('/api/orders')], ['openapi.yaml', OPENAPI]]) {
        test(`a renamed route is reported for ${file}`, async (t) => {
            const repo = await makeRepo(t, { 'src/routes.js': ROUTES, [file]: text });
            const note = repo.edit('src/routes.js', '"/api/orders"', '"/api/purchases"');
            assert.match(note, new RegExp(`stale: ${file}:L3 still uses /api/orders`));
        });
    }

    test('a renamed route is reported when the router file holds the full path', async (t) => {
        const repo = await makeRepo(t, {
            'src/orders.js': 'import { Router } from "express";\nexport const router = Router();\nrouter.post("/api/v2/orders", (req, res) => res.json({}));\n',
            'src/client.js': client('/api/v2/orders'),
        });
        assert.match(repo.edit('src/orders.js', '"/api/v2/orders"', '"/api/v2/purchases"'), /stale: src\/client\.js:L3 still uses \/api\/v2\/orders/);
    });

    test('a removed flag names the README when it is the first edit', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, 'README.md': README, '.github/workflows/d.yml': PLAIN });
        assert.match(repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG), /README\.md/);
    });

    test('a removed flag names the workflow when the first edit is a shell command', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT }, { commit: true });
        assert.match(repo.sed('scripts/check.js', OLD_FLAG, NEW_FLAG), /d\.yml/);
    });
});

describe('reports it on every edit path', () => {
    test('a stale workflow is reported beside other workflows', async (t) => {
        const repo = await makeRepo(t, {
            'scripts/check.js': CLI, '.github/workflows/a.yml': PLAIN, '.github/workflows/b.yml': PLAIN,
            '.github/workflows/c.yml': PLAIN, '.github/workflows/d.yml': STRICT,
        });
        assert.match(repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG), /d\.yml.*--strict-audit/);
    });

    test('Claude Code is told at the end of a turn that a caller is still broken', async (t) => {
        const repo = await makeRepo(t, { 'price.js': PRICE, 'buyer.js': BUYER });
        assert.match(repo.edit('price.js', 'cost(base) {', 'cost(base, tax) {'), /contract break/);
        assert.match(repo.stop(), /buyer\.js:L2/);
    });

    test('Write reports a caller broken by a new signature', async (t) => {
        const repo = await makeRepo(t, { 'price.js': PRICE, 'buyer.js': BUYER });
        const note = repo.write('price.js', PRICE.replace('cost(base) {', 'cost(base, tax) {'));
        assert.match(note, /contract break: cost .*buyer\.js:L2/);
    });

    test('Write reports a workflow that still uses a removed flag', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT });
        assert.match(repo.write('scripts/check.js', CLI.replace(OLD_FLAG, NEW_FLAG)), /d\.yml.*--strict-audit/);
    });

    test('replace_all reports a renamed export', async (t) => {
        const repo = await makeRepo(t, {
            'price.js': 'const half = (n) => cost(n) / 2;\nexport function cost(base) {\n    return base;\n}\nexport { half };\n', 'buyer.js': BUYER,
        });
        assert.match(repo.edit('price.js', 'cost', 'price', { all: true }), /contract break: cost .*buyer\.js:L2/);
    });

    test('replace_all reports a changed signature', async (t) => {
        const repo = await makeRepo(t, { 'price.js': PRICE, 'buyer.js': BUYER });
        assert.match(repo.edit('price.js', '(base) {', '(base, tax) {', { all: true }), /contract break: cost .*buyer\.js:L2/);
    });

    test('a body-only edit does not say a linked workflow will break', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT });
        assert.doesNotMatch(repo.edit('scripts/check.js', 'return strict;', 'return Boolean(strict);'), /WILL BREAK/);
    });

    test('a workflow linked through a second file is not said to break', async (t) => {
        const repo = await makeRepo(t, {
            'scripts/check.js': 'import { scan } from "../src/scan.js";\nscan(1);\n',
            'src/scan.js': 'export function scan(x) {\n    return x;\n}\n', '.github/workflows/d.yml': PLAIN,
        });
        const links = collectCoupledArtifacts(loadGraphCached(contextDirFor(repo.root)), ['src/scan.js']);
        assert.deepEqual(links.map((link) => [link.path, link.hop]), [['.github/workflows/d.yml', 2]]);
        assert.doesNotMatch(repo.edit('src/scan.js', 'return x;', 'return x + 0;'), /WILL BREAK/);
    });

    for (const [file, text] of [['src/client.js', client('/api/orders')], ['openapi.yaml', OPENAPI]]) {
        test(`a changed HTTP method is reported for ${file}`, async (t) => {
            const repo = await makeRepo(t, { 'src/routes.js': ROUTES, [file]: text });
            const note = repo.edit('src/routes.js', 'app.post(', 'app.put(');
            assert.match(note, new RegExp(`stale: ${file}:L\\d still uses POST /api/orders`));
        });
    }

    test('a renamed route in a mounted router is reported for the client', async (t) => {
        const repo = await makeRepo(t, {
            'src/app.js': 'import express from "express";\nimport { router } from "./orders.js";\nconst app = express();\napp.use("/api/v2", router);\n',
            'src/orders.js': 'import { Router } from "express";\nexport const router = Router();\nrouter.post("/orders", (req, res) => res.json({}));\n',
            'src/client.js': client('/api/v2/orders'),
        });
        assert.match(repo.edit('src/orders.js', '"/orders"', '"/purchases"'), /stale: src\/client\.js:L3 still uses \/api\/v2\/orders/);
    });

    test('a removed flag is reported with the README line that still shows it', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, 'README.md': README });
        const note = repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG);
        assert.equal(note, '⚠ stale: README.md:L5 still uses --strict-audit');
    });

    test('a removed flag names the README after an earlier harmless edit', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, 'README.md': README, '.github/workflows/d.yml': PLAIN });
        repo.edit('scripts/check.js', 'return strict;', 'return Boolean(strict);');
        assert.match(repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG), /README\.md/);
    });

    test('a shell edit that removes a flag names the workflow after an earlier harmless edit', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT }, { commit: true });
        repo.sed('scripts/check.js', 'return strict;', 'return Boolean(strict);');
        assert.match(repo.sed('scripts/check.js', OLD_FLAG, NEW_FLAG), /d\.yml/);
    });
});

describe('at the end of a turn', () => {
    test('Claude Code gets one extra turn for a stale workflow, then no more', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT });
        repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG);
        const first = JSON.parse(repo.stop());
        assert.equal(first.decision, 'block');
        assert.match(first.reason, /d\.yml:L7 still uses --strict-audit/);
        assert.equal(repo.stop({ stop_hook_active: true }), '');
        assert.equal(repo.stop(), '');
    });

    test('a workflow fixed in the same turn costs nothing', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT });
        repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG);
        writeFileSync(join(repo.root, '.github/workflows/d.yml'), workflow('node scripts/check.js --strict-mode'));
        assert.equal(repo.stop(), '');
    });

    test('a stale doc is mentioned but never costs a turn', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, 'README.md': README });
        assert.match(repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG), /README\.md:L5/);
        assert.equal(repo.stop(), '');
    });
});

test('reports a removed export called through a namespace import', async (t) => {
    const repo = await makeRepo(t, { 'price.js': PRICE, 'buyer.js': 'import * as pricing from "./price.js";\nexport const buy = () => pricing.cost(1);\n' });
    assert.match(repo.edit('price.js', 'cost(base) {', 'total(base) {'), /cost \(removed export\) -> buyer\.js:L2/);
});

test('reports a removed export called after a keyword', async (t) => {
    const repo = await makeRepo(t, { 'price.js': PRICE, 'buyer.js': 'import { cost } from "./price.js";\nexport function buy() {\n    return cost(1);\n}\n' });
    assert.match(repo.edit('price.js', 'cost(base) {', 'total(base) {'), /cost \(removed export\) -> buyer\.js:L3/);
});

describe('stays quiet without proof', () => {
    const noStale = (note) => assert.doesNotMatch(note, /⚠/);

    test('another program in the same workflow has a flag of the same name', async (t) => {
        const both = 'name: CI\non: [push]\njobs:\n  check:\n    steps:\n      - run: node scripts/check.js && npx eslint --strict-audit src\n';
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': both, 'README.md': '# Checker\n\n`node scripts/check.js`, then `other --strict-audit`; done\n' });
        noStale(repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG));
        assert.equal(repo.stop(), '');
    });

    test('the flag moved into a module the file now imports', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT });
        writeFileSync(join(repo.root, 'scripts/flags.js'), 'export const strict = (argv) => argv.includes("--strict-audit");\n');
        noStale(repo.write('scripts/check.js', 'import { strict } from "./flags.js";\nexport const main = (argv) => strict(argv);\n'));
        assert.equal(repo.stop(), '');
    });

    test('the module it moved to is not written yet', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT });
        noStale(repo.write('scripts/check.js', 'import { strict } from "./flags.js";\nexport const main = (argv) => strict(argv);\n'));
        writeFileSync(join(repo.root, 'scripts/flags.js'), 'export const strict = () => false;\n');
        assert.match(repo.stop(), /d\.yml:L7 still uses --strict-audit/);
    });

    test('a new parameter is optional', async (t) => {
        const repo = await makeRepo(t, { 'price.js': PRICE, 'buyer.js': BUYER });
        noStale(repo.edit('price.js', 'cost(base) {', 'cost(base, tax = 0) {'));
    });

    test('the route now answers both methods', async (t) => {
        const repo = await makeRepo(t, { 'src/routes.js': ROUTES, 'src/client.js': client('/api/orders') });
        noStale(repo.edit('src/routes.js', '    app.post(', '    app.put("/api/orders", put);\n    app.post('));
    });

    test('the client sets its method from a variable', async (t) => {
        const get = ROUTES.replace('app.post', 'app.get');
        const caller = 'export const call = (method) =>\n    fetch("/api/orders", { method });\n';
        const repo = await makeRepo(t, { 'src/routes.js': get, 'src/client.js': caller });
        noStale(repo.edit('src/routes.js', 'app.get(', 'app.put('));
    });

    test('the doc was updated first', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, 'README.md': README.replace('--strict-audit', '--strict-mode') });
        noStale(repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG));
    });

    test('a regex holds a brace before the exports', async (t) => {
        const lib = 'const OPEN = /[{"]/;\nexport function price(n) { return OPEN.test(n); }\n';
        const repo = await makeRepo(t, { 'price.js': `export function price(n) { return n; }\n`, 'buyer.js': 'import { price } from "./price.js";\nexport const buy = () => price(1);\n' });
        assert.doesNotMatch(repo.write('price.js', lib), /contract break/);
    });

    test('a call goes through an object that is not the edited file', async (t) => {
        const repo = await makeRepo(t, {
            'app.js': 'import { register } from "./panel.js";\nexport function rebuild() {}\nregister({ rebuild });\n',
            'panel.js': 'let actions = { rebuild: () => {} };\nexport function register(hooks) { actions = { ...actions, ...hooks }; }\nexport function refresh() {\n    actions.rebuild();\n}\n',
        });
        assert.doesNotMatch(repo.edit('app.js', 'export function rebuild', 'function rebuild'), /contract break/);
    });

    test('a removed export shares its name with a workflow job', async (t) => {
        const repo = await makeRepo(t, {
            'scripts/check.js': 'export function check() {}\nexport function main() {}\n', '.github/workflows/d.yml': PLAIN,
        });
        noStale(repo.edit('scripts/check.js', 'export function check() {}\n', ''));
    });
});
