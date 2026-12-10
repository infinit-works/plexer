import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
    DEFAULT_MIDDLEWARE_CONFIG,
    loadMiddlewareConfig,
    resetMiddlewareConfig,
    setMiddlewareConfigValue,
} from '../src/config/middleware.js';
import {
    classifyExecFilterKind,
    compressCommandOutput,
    isCacheableReadOnlyCommand,
    shouldAutoCompressCommand,
} from '../src/exec/compress.js';
import { runExecCommand } from '../src/exec/run.js';

describe('Middleware Config & plexer exec Deterministic Output Compressor', () => {
    it('loads layered middleware config with env kill-switches and zero root dotfiles', () => {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-cfg-'));
        const fakeHome = mkdtempSync(join(tmpdir(), 'plexer-home-'));
        try {
            mkdirSync(join(repo, 'plexer', '.cache'), { recursive: true });
            const globalCfg = join(fakeHome, '.config', 'plexer', 'config.json');
            const base = loadMiddlewareConfig(repo, { globalPath: globalCfg, env: {} });
            assert.deepEqual(base, DEFAULT_MIDDLEWARE_CONFIG);
            assert.equal(base.terse, true);

            setMiddlewareConfigValue('terse', 'false', { global: true, globalPath: globalCfg });
            setMiddlewareConfigValue('execMaxBytes', '4096', { repoRoot: repo });
            assert.equal(existsSync(join(repo, '.plexer')), false, 'must never create .plexer/ root dotfile');
            assert.equal(existsSync(join(repo, 'plexer', '.cache', 'middleware.json')), true);

            const loaded = loadMiddlewareConfig(repo, { globalPath: globalCfg, env: {} });
            assert.equal(loaded.terse, false);
            assert.equal(loaded.execMaxBytes, 4096);

            // Env overrides and kill-switches override file layers
            const envReEnabled = loadMiddlewareConfig(repo, {
                globalPath: globalCfg,
                env: { PLEXER_TERSE: '1' },
            });
            assert.equal(envReEnabled.terse, true);

            setMiddlewareConfigValue('terse', 'true', { global: true, globalPath: globalCfg });
            const killed = loadMiddlewareConfig(repo, {
                globalPath: globalCfg,
                env: { PLEXER_NO_EXEC_COMPRESS: '1', PLEXER_NO_TERSE: '1' },
            });
            assert.equal(killed.execCompress, false);
            assert.equal(killed.terse, false);

            resetMiddlewareConfig({ repoRoot: repo });
            const afterReset = loadMiddlewareConfig(repo, { globalPath: globalCfg, env: {} });
            assert.equal(afterReset.execMaxBytes, DEFAULT_MIDDLEWARE_CONFIG.execMaxBytes);
        } finally {
            rmSync(repo, { recursive: true, force: true });
            rmSync(fakeHome, { recursive: true, force: true });
        }
    });

    it('classifies auto-wrap eligibility safely and never misclassifies inline scripts as test runners', () => {
        assert.equal(shouldAutoCompressCommand('node --test test/foo.test.js'), true);
        assert.equal(shouldAutoCompressCommand('python3 -m unittest -v tests/test_a.py'), true);
        assert.equal(shouldAutoCompressCommand('git diff'), false);
        assert.equal(shouldAutoCompressCommand('python3 script.py'), false);
        assert.equal(shouldAutoCompressCommand('gh pr view 12'), false);
        assert.equal(shouldAutoCompressCommand('stylua --check src/'), false);
        assert.equal(shouldAutoCompressCommand('git status && npm test'), true);

        // Safety bypasses
        assert.equal(shouldAutoCompressCommand('npm run dev', { isDaemon: true }), false);
        assert.equal(shouldAutoCompressCommand('plexer ask "foo"'), false);
        assert.equal(shouldAutoCompressCommand('TMPDIR=/var/tmp PLEXER_NO_DAEMON=1 node bin/plexer.js exec -- ls'), false);
        assert.equal(shouldAutoCompressCommand('echo hello'), false);
        assert.equal(shouldAutoCompressCommand('git commit -m "wip"'), false);
        assert.equal(shouldAutoCompressCommand('npm test | tail -n 20'), false);

        // Inline scripts containing test strings must NOT be classified as test runners
        assert.equal(classifyExecFilterKind('node -e \'console.log("node --test")\''), 'generic');
        assert.equal(classifyExecFilterKind('python3 -c "print(\'pytest\')"'), 'generic');
        assert.equal(classifyExecFilterKind('node --test test/a.test.js'), 'tests');
        assert.equal(classifyExecFilterKind('git diff main'), 'git');

        // Read-only cache allowlist
        assert.equal(isCacheableReadOnlyCommand('npm test'), true);
        assert.equal(isCacheableReadOnlyCommand('git status'), true);
        assert.equal(isCacheableReadOnlyCommand('eslint --fix src/'), false);
        assert.equal(isCacheableReadOnlyCommand('npm test && rm -rf tmp'), false);
    });

    it('compresses noisy test failures, git diffs, ANSI codes, and repeated lines without inflating', () => {
        // 300 passing unittest lines + 1 failure -> >90% compression keeping failure intact
        const pyLines = [];
        for (let i = 1; i <= 300; i++) {
            pyLines.push(`test_case_${String(i).padStart(3, '0')} (tests.test_app.Suite.test_case_${i}) ... ok`);
        }
        pyLines.push('test_case_301_cap (tests.test_app.Suite.test_case_301_cap) ... FAIL');
        pyLines.push('======================================================================');
        pyLines.push('FAIL: test_case_301_cap (tests.test_app.Suite.test_case_301_cap)');
        pyLines.push('AssertionError: 12500 not less than or equal to 10000');
        pyLines.push('Ran 301 tests in 0.012s');
        pyLines.push('FAILED (failures=1)');
        const pyRaw = pyLines.join('\n');
        const pyComp = compressCommandOutput('python3 -m unittest -v tests/test_app.py', pyRaw, { exitCode: 1, maxBytes: 4000 });
        assert.ok(pyComp.compressedBytes < pyComp.rawBytes * 0.15, `Expected >85% test compression, got ${pyComp.compressedBytes}/${pyComp.rawBytes}`);
        assert.match(pyComp.text, /AssertionError: 12500 not less than or equal to 10000/);
        assert.match(pyComp.text, /FAILED \(failures=1\)/);

        // Oversized git diff -> stat summary + bounded hunks + spill hint
        const diffBlocks = [];
        for (let f = 1; f <= 30; f++) {
            diffBlocks.push(`diff --git a/src/mod_${f}.js b/src/mod_${f}.js`);
            diffBlocks.push('index 1111111..2222222 100644');
            diffBlocks.push(`--- a/src/mod_${f}.js`);
            diffBlocks.push(`+++ b/src/mod_${f}.js`);
            diffBlocks.push('@@ -1,5 +1,5 @@');
            for (let l = 0; l < 12; l++) diffBlocks.push(`+export const line_${f}_${l} = "${'x'.repeat(30)}";`);
        }
        const diffRaw = diffBlocks.join('\n');
        const diffComp = compressCommandOutput('git diff', diffRaw, { exitCode: 0, maxBytes: 3000, spillPath: '/tmp/fake.log' });
        assert.ok(diffComp.compressedBytes <= 3200);
        assert.match(diffComp.text, /src\/mod_1\.js \(\+12\/-0\)/);
        assert.match(diffComp.text, /\/tmp\/fake\.log/);

        // Short output must never be inflated
        const tiny = compressCommandOutput('git status', 'On branch main\nnothing to commit\n', { exitCode: 0 });
        assert.ok(tiny.compressedBytes <= tiny.rawBytes);
    });

    it('runs commands preserving exact exit codes, creates spill logs on truncation, and uses exec cache', async () => {
        let outPass = '';
        const rOk = await runExecCommand(['--', process.execPath, '-e', 'console.log("hello-exec")'], {
            out: (s) => { outPass += s; },
            err: () => {},
        });
        assert.equal(rOk.exitCode, 0);
        assert.match(outPass, /hello-exec/);

        let outFail = '';
        const rFail = await runExecCommand(['--', process.execPath, '-e', 'console.error("boom-err"); process.exit(3);'], {
            out: (s) => { outFail += s; },
            err: () => {},
        });
        assert.equal(rFail.exitCode, 3);
        assert.match(outFail, /boom-err/);

        // Cache hit path skips child execution
        let cachedOut = '';
        const rHit = await runExecCommand(['--', 'git', 'status'], {
            out: (s) => { cachedOut += s; },
            err: () => {},
            cacheGet: async () => ({ exitCode: 0, text: 'CACHED_GIT_STATUS', rawBytes: 17 }),
        });
        assert.equal(rHit.cached, true);
        assert.equal(rHit.exitCode, 0);
        assert.match(cachedOut, /CACHED_GIT_STATUS/);

        // Spill file created when output exceeds --max-bytes
        let outSpill = '';
        const rBig = await runExecCommand(['--max-bytes', '1800', '--', process.execPath, '-e', 'for(let i=0;i<300;i++) console.log("row_" + i + "_" + "z".repeat(40));'], {
            out: (s) => { outSpill += s; },
            err: () => {},
        });
        assert.equal(rBig.exitCode, 0);
        assert.ok(rBig.compressedBytes <= 2000);
        const spillMatch = /saved: ([^\s]+exec-[0-9a-f]+\.log)/.exec(outSpill);
        assert.ok(spillMatch, `Expected spill path in output: ${outSpill.slice(-200)}`);
        assert.equal(existsSync(spillMatch[1]), true);
        assert.ok(readFileSync(spillMatch[1], 'utf8').includes('row_299_'));
        rmSync(spillMatch[1], { force: true });
    });
});
