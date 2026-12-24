import assert from 'node:assert/strict';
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

async function makeRepo(t, files) {
    const root = mkdtempSync(join(tmpdir(), 'plexer-known-bugs-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, '.git'));
    for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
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
        stop: () => dispatchHostEvent('stop', { ...claude, hook_event_name: 'Stop', stop_hook_active: false }, opts),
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

describe('known bugs: controls', () => {
    test('a stale workflow is reported when it is the only one', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT });
        const note = repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG);
        assert.match(note, /WILL BREAK:1/);
        assert.match(note, /d\.yml.*--strict-audit/);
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
            assert.ok(note.includes(file) && note.includes('stale /api/orders'), note);
        });
    }

    test('a renamed route is reported when the router file holds the full path', async (t) => {
        const repo = await makeRepo(t, {
            'src/orders.js': 'import { Router } from "express";\nexport const router = Router();\nrouter.post("/api/v2/orders", (req, res) => res.json({}));\n',
            'src/client.js': client('/api/v2/orders'),
        });
        assert.match(repo.edit('src/orders.js', '"/api/v2/orders"', '"/api/v2/purchases"'), /src\/client\.js.*stale \/api\/v2\/orders/);
    });

    test('a removed flag names the README when it is the first edit', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, 'README.md': README, '.github/workflows/d.yml': PLAIN });
        assert.match(repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG), /README\.md/);
    });

    test('a removed flag names the workflow when the first edit is a shell command', async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT });
        assert.match(repo.sed('scripts/check.js', OLD_FLAG, NEW_FLAG), /d\.yml/);
    });
});

describe('known bugs', () => {
    test('a stale workflow is reported beside other workflows', {
        todo: 'A verified stale file is dropped when the note already lists three other linked files.',
    }, async (t) => {
        const repo = await makeRepo(t, {
            'scripts/check.js': CLI, '.github/workflows/a.yml': PLAIN, '.github/workflows/b.yml': PLAIN,
            '.github/workflows/c.yml': PLAIN, '.github/workflows/d.yml': STRICT,
        });
        assert.match(repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG), /d\.yml.*--strict-audit/);
    });

    test('Claude Code is told at the end of a turn that a caller is still broken', {
        todo: 'The end-of-turn check needs a turn_id, which Claude Code does not send, so it never runs there.',
    }, async (t) => {
        const repo = await makeRepo(t, { 'price.js': PRICE, 'buyer.js': BUYER });
        assert.match(repo.edit('price.js', 'cost(base) {', 'cost(base, tax) {'), /contract break/);
        assert.match(repo.stop(), /buyer\.js:L2/);
    });

    test('Write reports a caller broken by a new signature', {
        todo: 'The Write tool skips the caller check that Edit runs for the same change.',
    }, async (t) => {
        const repo = await makeRepo(t, { 'price.js': PRICE, 'buyer.js': BUYER });
        const note = repo.write('price.js', PRICE.replace('cost(base) {', 'cost(base, tax) {'));
        assert.match(note, /contract break: cost .*buyer\.js:L2/);
    });

    test('Write reports a workflow that still uses a removed flag', {
        todo: 'The Write tool lists the linked file but skips the stale-reference check that Edit runs.',
    }, async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT });
        assert.match(repo.write('scripts/check.js', CLI.replace(OLD_FLAG, NEW_FLAG)), /d\.yml.*--strict-audit/);
    });

    test('replace_all reports a renamed export', {
        todo: 'Only the first replacement is undone when the old text is rebuilt, so the removed export is missed.',
    }, async (t) => {
        const repo = await makeRepo(t, {
            'price.js': 'const half = (n) => cost(n) / 2;\nexport function cost(base) {\n    return base;\n}\nexport { half };\n', 'buyer.js': BUYER,
        });
        assert.match(repo.edit('price.js', 'cost', 'price', { all: true }), /contract break: cost .*buyer\.js:L2/);
    });

    test('replace_all reports a changed signature', {
        todo: 'Only the first replacement is undone when the old text is rebuilt, so the changed signature is missed.',
    }, async (t) => {
        const repo = await makeRepo(t, { 'price.js': PRICE, 'buyer.js': BUYER });
        assert.match(repo.edit('price.js', '(base) {', '(base, tax) {', { all: true }), /contract break: cost .*buyer\.js:L2/);
    });

    test('a body-only edit does not say a linked workflow will break', {
        todo: 'Every directly linked workflow or manifest is labelled WILL BREAK, even when the edit breaks nothing.',
    }, async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT });
        assert.doesNotMatch(repo.edit('scripts/check.js', 'return strict;', 'return Boolean(strict);'), /WILL BREAK/);
    });

    test('a workflow linked through a second file is not said to break', {
        todo: 'The edit note loses the link distance, so a workflow two links away is labelled WILL BREAK.',
    }, async (t) => {
        const repo = await makeRepo(t, {
            'scripts/check.js': 'import { scan } from "../src/scan.js";\nscan(1);\n',
            'src/scan.js': 'export function scan(x) {\n    return x;\n}\n', '.github/workflows/d.yml': PLAIN,
        });
        const links = collectCoupledArtifacts(loadGraphCached(contextDirFor(repo.root)), ['src/scan.js']);
        assert.deepEqual(links.map((link) => [link.path, link.hop]), [['.github/workflows/d.yml', 2]]);
        assert.doesNotMatch(repo.edit('src/scan.js', 'return x;', 'return x + 0;'), /WILL BREAK/);
    });

    for (const [file, text] of [['src/client.js', client('/api/orders')], ['openapi.yaml', OPENAPI]]) {
        test(`a changed HTTP method is reported for ${file}`, {
            todo: 'A route whose path stays but whose HTTP method changes is treated as still present.',
        }, async (t) => {
            const repo = await makeRepo(t, { 'src/routes.js': ROUTES, [file]: text });
            const note = repo.edit('src/routes.js', 'app.post(', 'app.put(');
            assert.ok(note.includes(file) && /stale [^\n]*\/api\/orders/.test(note), note);
        });
    }

    test('a renamed route in a mounted router is reported for the client', {
        todo: 'The route is compared without its mount prefix, so a client using the full path is not matched.',
    }, async (t) => {
        const repo = await makeRepo(t, {
            'src/app.js': 'import express from "express";\nimport { router } from "./orders.js";\nconst app = express();\napp.use("/api/v2", router);\n',
            'src/orders.js': 'import { Router } from "express";\nexport const router = Router();\nrouter.post("/orders", (req, res) => res.json({}));\n',
            'src/client.js': client('/api/v2/orders'),
        });
        assert.match(repo.edit('src/orders.js', '"/orders"', '"/purchases"'), /src\/client\.js.*stale [^\n]*\/orders/);
    });

    test('a removed flag is reported with the README line that still shows it', {
        todo: 'Docs are left out of the stale-reference check, so the note names README.md without the flag or line.',
    }, async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, 'README.md': README });
        const note = repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG);
        assert.match(note, /README\.md[^\n]*--strict-audit/);
        assert.match(note, /README\.md:L?5\b/);
    });

    test('a removed flag names the README after an earlier harmless edit', {
        todo: 'The first note for a file silences later ones, so a later edit that makes the README wrong says nothing.',
    }, async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, 'README.md': README, '.github/workflows/d.yml': PLAIN });
        repo.edit('scripts/check.js', 'return strict;', 'return Boolean(strict);');
        assert.match(repo.edit('scripts/check.js', OLD_FLAG, NEW_FLAG), /README\.md/);
    });

    test('a shell edit that removes a flag names the workflow after an earlier harmless edit', {
        todo: 'The first shell-edit note for a file silences later ones, even when a workflow still uses the removed flag.',
    }, async (t) => {
        const repo = await makeRepo(t, { 'scripts/check.js': CLI, '.github/workflows/d.yml': STRICT });
        repo.sed('scripts/check.js', 'return strict;', 'return Boolean(strict);');
        assert.match(repo.sed('scripts/check.js', OLD_FLAG, NEW_FLAG), /d\.yml/);
    });
});
