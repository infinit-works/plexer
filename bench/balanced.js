import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'plexer balanced '));
const repo = join(root, 'repo');
const cli = fileURLToPath(new URL('../bin/plexer.js', import.meta.url));
const rokitRoot = process.env.ROKIT_ROOT || (existsSync(join(homedir(), '.rokit')) ? join(homedir(), '.rokit') : '');
const env = { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: '', XDG_CACHE_HOME: join(root, '.cache'), PLEXER_NO_DAEMON: '1', ...(rokitRoot ? { ROKIT_ROOT: rokitRoot } : {}) };
const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: repo, env, encoding: 'utf8', timeout: 30000 });
const results = [];
function measure(task, args, verify) {
    const start = performance.now();
    const output = run(...args);
    const ms = performance.now() - start;
    verify(output);
    results.push({ task, ms: Math.round(ms), bytes: Buffer.byteLength(output) });
}

try {
    mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo, env });
    const target = join(repo, 'price.js');
    const source = (n) => `export function price(count) { return count * ${n}; }\n`;
    writeFileSync(target, source(2));
    const callers = ['cart.js', 'invoice.js'];
    for (const file of callers) {
        writeFileSync(join(repo, file), "import { price } from './price.js';\nexport function total() { return price(3); }\n");
    }
    execFileSync('git', ['add', '.'], { cwd: repo, env });
    run('build');
    measure('lookup', ['read', 'price.js:price'], (out) => assert.match(out, /count \* 2/));
    measure('small edit', ['edit', 'price.js:price', '--body', source(5).trim()], () => {
        assert.equal(readFileSync(target, 'utf8').trim(), source(5).trim());
    });
    measure('multi-file change', ['rename', 'price.js:price', 'unitPrice', '--no-lsp'], () => {
        assert.match(readFileSync(target, 'utf8'), /function unitPrice\(count\).*count \* 5/);
        for (const file of callers) {
            const content = readFileSync(join(repo, file), 'utf8');
            assert.match(content, /import \{ unitPrice \}/);
            assert.match(content, /return unitPrice\(3\)/);
        }
    });
    const mean = (key) => Math.round(results.reduce((total, item) => total + item[key], 0) / results.length);
    console.log(JSON.stringify({ results, equalWeightMean: { ms: mean('ms'), bytes: mean('bytes') } }));
} finally {
    rmSync(root, { recursive: true, force: true });
}
