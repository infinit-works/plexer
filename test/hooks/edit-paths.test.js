import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { resolveEdit } from '../../src/hooks/engine/post-tool/before-text.js';
import { makeRepo } from '../helpers/hook-repo.js';

const PRICE = 'export function cost(base) {\n    return base * 2;\n}\n';
const BUYER = 'import { cost } from "./price.js";\n\nexport function checkout(cart) {\n    return cost(cart.total);\n}\n';
const SHOP = { 'src/price.js': PRICE, 'src/buyer.js': BUYER };

const CLI = 'export function main(argv) {\n    return argv.includes("--strict-audit");\n}\n';
const CHECKER = { 'scripts/check.js': CLI, 'README.md': '# Checker\n\nRun `node scripts/check.js --strict-audit` first.\n' };

const BROKEN = '⚠ contract break: cost (removed export) -> src/buyer.js:L4';
const RENAME = "sed -i 's/function cost/function total/'";
const RENAME_BACK = "sed -i 's/function total/function cost/'";

/** Runs a command in the session's directory, then the hook. */
function shell(repo, command) {
    execFileSync('bash', ['-c', command], { cwd: repo.claude.cwd, stdio: 'ignore' });
    return repo.postTool('Bash', { command }, { stdout: '', stderr: '', interrupted: false });
}

const stopReason = (repo) => JSON.parse(repo.stop() || '{}').reason ?? '';

describe('undoing a patch that has no position', () => {
    const undo = (afterText, oldText, newText) => resolveEdit({
        repoRoot: '/nonexistent', rel: 'a.js', afterText, chunks: [{ oldText, newText, startLine: 0 }],
    }).beforeText;

    test('a common new line in a large file costs little and proves nothing', () => {
        const entry = '    {\n        enabled: false,\n    },\n';
        const start = performance.now();
        assert.equal(undo(entry.repeat(30000), 'enabled: true,', 'enabled: false,'), null);
        assert.ok(performance.now() - start < 500);
    });

    test('the only place that leaves the old text unique is still found', () => {
        assert.equal(undo('a();\nb();\nc();\nb();\n', 'b();\nc();', 'c();'), 'a();\nb();\nb();\nc();\nb();\n');
        assert.equal(undo('x = f(1, 2);\ny = f(1);\nz = g(1, 2);\n', '(1);', '(1, 2);'), null);
    });
});

describe('shell edits from a subfolder', () => {
    for (const [cwd, command] of [
        ['src', `${RENAME} price.js`],
        ['', `cd src && ${RENAME} price.js`],
        ['src', `cd .. && ${RENAME} src/price.js`],
    ]) {
        test(`\`${command}\` in ${cwd || 'the root'} is checked`, async (t) => {
            const repo = await makeRepo(t, SHOP, { commit: true });
            repo.claude.cwd = join(repo.root, cwd);
            assert.equal(shell(repo, command), BROKEN);
            assert.match(stopReason(repo), /src\/buyer\.js:L1/);
        });
    }

    test('a command is checked when the host reports the directory it ended in', async (t) => {
        const repo = await makeRepo(t, SHOP, { commit: true });
        const command = `cd src && ${RENAME} price.js`;
        execFileSync('bash', ['-c', command], { cwd: repo.root });
        repo.claude.cwd = join(repo.root, 'src');
        assert.equal(repo.postTool('Bash', { command }, {}), BROKEN);
    });

    test('a file of a nested project is not taken for the one at the same path here', async (t) => {
        const repo = await makeRepo(t, SHOP, { commit: true });
        const nested = await makeRepo(t, SHOP);
        execFileSync('cp', ['-r', nested.root, join(repo.root, 'nested')]);
        writeFileSync(join(repo.root, 'src/price.js'), PRICE.replace('cost', 'total'));
        assert.equal(shell(repo, `cd nested && ${RENAME} src/price.js`), '');
    });
});

describe('a break that was reverted and made again', () => {
    const reverts = {
        'the opposite command': (repo) => shell(repo, `${RENAME_BACK} src/price.js`),
        'git checkout': (repo) => shell(repo, 'git checkout src/price.js'),
        'an edit': (repo) => repo.edit('src/price.js', 'function total', 'function cost'),
        'something no hook saw': (repo) => writeFileSync(join(repo.root, 'src/price.js'), PRICE),
    };
    for (const [name, revert] of Object.entries(reverts)) {
        test(`is reported again after ${name}`, async (t) => {
            const repo = await makeRepo(t, SHOP, { commit: true });
            assert.equal(shell(repo, `${RENAME} src/price.js`), BROKEN);
            revert(repo);
            repo.claude.prompt_id = 'prompt-2';
            assert.equal(shell(repo, `${RENAME} src/price.js`), BROKEN);
        });
    }

    test('is reported again for a doc', async (t) => {
        const repo = await makeRepo(t, CHECKER, { commit: true });
        const stale = '⚠ stale: README.md:L3 still uses --strict-audit';
        assert.equal(repo.sed('scripts/check.js', 'strict-audit', 'strict-mode'), stale);
        assert.equal(repo.sed('scripts/check.js', 'strict-mode', 'strict-audit'), '');
        repo.claude.prompt_id = 'prompt-2';
        assert.equal(repo.sed('scripts/check.js', 'strict-audit', 'strict-mode'), stale);
    });

    test('is not repeated by later commands of the same prompt', async (t) => {
        const repo = await makeRepo(t, SHOP, { commit: true });
        assert.equal(shell(repo, `${RENAME} src/price.js`), BROKEN);
        assert.doesNotMatch(shell(repo, "sed -i 's/base \\* 2/base * 3/' src/price.js"), /contract break/);
    });
});

test('a second new parameter is reported in the same prompt', async (t) => {
    const repo = await makeRepo(t, SHOP, { commit: true });
    assert.match(repo.sed('src/price.js', 'cost(base)', 'cost(base, rate)'), /cost \(needs 2 args, got 1\)/);
    repo.edit('src/buyer.js', 'cost(cart.total)', 'cost(cart.total, 2)');
    assert.match(repo.sed('src/price.js', 'cost(base, rate)', 'cost(base, rate, cur)'), /cost \(needs 3 args, got 2\)/);
});

describe('several edits of one signature in a turn', () => {
    const signatures = (repo, ...steps) => steps.slice(1).forEach((next, i) => repo.edit('src/price.js', steps[i], next));

    test('a caller that is still broken is named at the end', async (t) => {
        const repo = await makeRepo(t, SHOP);
        signatures(repo, 'cost(base)', 'cost(base, rate)', 'cost(base, rate, cur)', 'cost(base, rate)');
        assert.match(stopReason(repo), /src\/buyer\.js:L4/);
    });

    test('a rename that is undone with a new parameter is named at the end', async (t) => {
        const repo = await makeRepo(t, SHOP);
        signatures(repo, 'cost(base)', 'total(base)', 'cost(base, rate)');
        assert.match(stopReason(repo), /src\/buyer\.js:L4/);
    });

    test('a signature that is back to what it was costs nothing', async (t) => {
        const repo = await makeRepo(t, SHOP);
        signatures(repo, 'cost(base)', 'cost(base, rate)', 'total(base)', 'cost(base)');
        assert.equal(repo.stop(), '');
    });

    test('a file that loads the module at run time is still named at the end', async (t) => {
        const repo = await makeRepo(t, {
            'src/price.js': PRICE,
            'src/load.js': 'export async function run(cart) {\n    const { cost } = await import("./price.js");\n    return cost(cart.total);\n}\n',
        });
        signatures(repo, 'cost(base)', 'cost(base, rate)', 'cost(base, rate, cur)', 'cost(base, rate)');
        assert.match(stopReason(repo), /src\/load\.js:L3/);
    });
});

describe('what the messages say', () => {
    const issues = (repo) => stopReason(repo).split('\n').slice(1);

    test('the end-of-turn message has one plain line for each caller', async (t) => {
        const repo = await makeRepo(t, { ...SHOP, 'src/cart.js': BUYER });
        repo.edit('src/price.js', 'function cost', 'function total');
        assert.deepEqual(issues(repo).sort(), [
            'src/buyer.js:L1 still uses cost (changed in src/price.js)',
            'src/cart.js:L1 still uses cost (changed in src/price.js)',
        ]);
    });

    test('a caller that is also a linked file is listed once', async (t) => {
        const repo = await makeRepo(t, {
            'scripts/check.js': 'export function cost(base) {\n    return base;\n}\n',
            'scripts/buy.js': 'import { cost } from "./check.js";\nconsole.log(cost(2));\nconst lazy = () => import("./check.js");\n',
        });
        repo.edit('scripts/check.js', 'cost(base)', 'cost(base, rate)');
        assert.deepEqual(issues(repo), ['scripts/buy.js:L2 calls cost with 1 of 2 required args (changed in scripts/check.js)']);
    });

    test('a caller named in a break is not listed again below it', async (t) => {
        const repo = await makeRepo(t, SHOP);
        assert.equal(repo.edit('src/price.js', 'export function cost(base)', 'export function cost(base, rate)'), '⚠ contract break: cost (needs 2 args, got 1) -> src/buyer.js:L4');
    });

    test('a caller that is not named in a break is still listed', async (t) => {
        const repo = await makeRepo(t, { ...SHOP, 'src/cart.js': BUYER.replace('cost(cart.total)', 'cost(cart.total, 1)') });
        const note = repo.edit('src/price.js', 'export function cost(base)', 'export function cost(base, rate)');
        assert.match(note, /contract break: .*src\/buyer\.js:L4/);
        assert.match(note, /calls ← .*src\/cart\.js:L4/);
        assert.doesNotMatch(note, /← .*src\/buyer\.js/);
    });
});
