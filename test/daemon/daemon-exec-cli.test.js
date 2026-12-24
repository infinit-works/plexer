import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { emptyAgySession, resetSessionForCompaction } from '../../src/hooks/session.js';
import { decodeBatchPayload } from '../../src/cli/batch.js';
import { runCli } from '../../src/cli/cli-main.js';
import { startDaemon } from '../../src/daemon/plexerd.js';
import { sendDaemonRpc } from '../../src/util/socket-path.js';
import { isCacheableReadOnlyCommand, shouldAutoCompressCommand } from '../../src/exec/compress.js';
import { runExecCommand } from '../../src/exec/run.js';
import { buildGraph } from '../../src/graph/build.js';
import * as distillMod from '../../src/hooks/prompt/distill.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

async function runCliCaptured(argv, opts = {}) {
    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    class ExitTrap extends Error {
        constructor(code) { super(`exit ${code}`); this.code = code; }
    }
    try {
        await runCli(['node', 'plexer', ...argv], {
            isCaptured: true,
            cwd: opts.cwd ?? process.cwd(),
            sessionId: opts.sessionId ?? null,
            sessionCache: opts.sessionCache ?? null,
            cacheGet: opts.cacheGet,
            cacheSet: opts.cacheSet,
            writeOut: (s) => { stdout += String(s ?? ''); },
            writeErr: (s) => { stderr += String(s ?? ''); },
            exit: (code = 0) => { throw new ExitTrap(Number(code) || 0); },
        });
    } catch (err) {
        if (err instanceof ExitTrap) exitCode = err.code;
        else throw err;
    }
    return { exitCode, stdout, stderr };
}

describe('v3.4 daemon, exec, CLI, prompt distill, and cycle-break regressions', () => {
    it('distillPromptQueries handles regex-metachar filenames, preserves superstrings, drops /app/ hardcoding, and hides internal exports', async () => {
        assert.deepEqual(Object.keys(distillMod), ['distillPromptQueries']);
        const distillSrc = readFileSync(join(REPO_ROOT, 'src/hooks/prompt/distill.js'), 'utf8');
        const vocabSrc = readFileSync(join(REPO_ROOT, 'src/hooks/prompt/vocab.js'), 'utf8');
        assert.equal(distillSrc.includes('/app/'), false, 'distill.js must have zero /app/ hardcoding');
        assert.equal(vocabSrc.includes('/app/'), false, 'vocab.js must have zero /app/ hardcoding');

        const repo = mkdtempSync(join(tmpdir(), 'plexer-distill-v34-'));
        try {
            mkdirSync(join(repo, 'src', 'pages'), { recursive: true });
            writeFileSync(
                join(repo, 'src', 'pages', '[id].tsx'),
                'export function renderDetailPage(id: string) { return id; }\n',
            );
            writeFileSync(
                join(repo, 'src', 'c++.cpp'),
                'int computeMatrixRank(int n) { return n * 2; }\n',
            );
            writeFileSync(
                join(repo, 'src', 'dom.js'),
                'export class Node {}\nexport class NodeList { constructor(items) { this.items = items; } }\nexport function walkNodeList(list) { return list.items; }\n',
            );
            await buildGraph(repo, { force: true });

            // Regex metacharacters in filenames ([id].tsx, c++.cpp) must not throw and must be retained
            const metaPrompt = [
                '## Routing & Native Parser',
                '- Update `renderDetailPage` inside `src/pages/[id].tsx` so dynamic route params validate cleanly before rendering.',
                '- Update `computeMatrixRank` inside `src/c++.cpp` so zero-dimension inputs return early without overflowing.',
            ].join('\n');
            const metaQueries = distillMod.distillPromptQueries(repo, null, metaPrompt);
            assert.ok(Array.isArray(metaQueries) && metaQueries.length >= 2);
            const joinedMeta = metaQueries.join(' ');
            assert.ok(joinedMeta.includes('[id].tsx') || joinedMeta.includes('renderDetailPage'));
            assert.ok(joinedMeta.includes('c++.cpp') || joinedMeta.includes('computeMatrixRank'));

            // Superstring preservation: Node must never corrupt NodeList into List
            const superPrompt = [
                '## DOM Traversal',
                '- Ensure `Node` instances serialize cleanly with their parent references preserved across updates.',
                '- Ensure `NodeList` iteration via `walkNodeList` skips detached children without mutating the underlying array.',
                '- Ensure `NodeList` length checks handle empty collections gracefully when `Node` has no children.',
            ].join('\n');
            const superQueries = distillMod.distillPromptQueries(repo, null, superPrompt);
            assert.ok(Array.isArray(superQueries) && superQueries.length >= 1);
            const joinedSuper = superQueries.join(' ');
            assert.ok(joinedSuper.includes('NodeList') || joinedSuper.includes('walkNodeList'), `Expected NodeList preserved, got: ${joinedSuper}`);
            assert.equal(/\bList\b/.test(joinedSuper), false, `Node must not corrupt NodeList into bare List: ${joinedSuper}`);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('isCacheableReadOnlyCommand rejects mutating find and git branch while allowing read-only forms', () => {
        for (const bad of [
            'find . -delete',
            'find . -name "*.tmp" -delete',
            'find . -exec rm {} +',
            'find . -execdir chmod 600 {} \\;',
            'find . -ok rm {} \\;',
            'find . -okdir rm {} \\;',
            'find . -fprint /tmp/out',
            'find . -fprintf /tmp/out %p',
            'git branch -D foo',
            'git branch -d foo',
            'git branch --delete foo',
            'git branch -m old new',
            'git branch -M old new',
            'git branch -c old new',
            'git branch -C old new',
            'git branch newbranch',
            'git branch -v newbranch',
            'git -C /tmp/repo branch -D foo',
            'git -C /tmp/repo branch newbranch',
        ]) {
            assert.equal(isCacheableReadOnlyCommand(bad), false, `Mutating command must NOT be cacheable: ${bad}`);
        }

        for (const ok of [
            'git branch',
            'git branch --list',
            'git branch -l',
            'git branch --list "feat/*"',
            'git branch --show-current',
            'git branch -a',
            'git branch --all',
            'git branch -r',
            'git branch -vv',
            'git branch --merged main',
            'git branch --no-merged',
            'git branch --contains HEAD',
            'git -C /tmp/repo branch --show-current',
            'find src -name "*.js"',
        ]) {
            assert.equal(isCacheableReadOnlyCommand(ok), true, `Read-only command should remain cacheable: ${ok}`);
        }
    });

    it('shouldAutoCompressCommand skips fast search/listing, bounded git, and interactive infra commands', () => {
        for (const skip of [
            'find src',
            'find src -name "*.js"',
            'fd controller',
            'tree src',
            'ls -la',
            'grep foo src',
            'rg bar',
            'git status',
            'git diff -- src/a.js',
            'git diff --stat',
            'git diff src/a.js',
            'git log -n 20',
            'git log -5',
            'git log -- src/a.js',
            'docker run -it ubuntu bash',
            'docker run -i alpine',
            'docker run --interactive alpine',
            'docker exec -it myctr sh',
            'docker exec myctr ls',
            'kubectl exec -it pod-1 -- sh',
            'kubectl attach pod-1',
            'kubectl edit deploy/web',
            'kubectl port-forward svc/web 8080:80',
            'terraform apply',
            'terraform destroy',
            'git diff',
            'git log',
            'python3 script.py',
            'gh pr view 10',
            'stylua --check src/',
        ]) {
            assert.equal(shouldAutoCompressCommand(skip), false, `Command should NOT auto-compress: ${skip}`);
        }

        for (const wrap of [
            'npm test',
            'node --test test/a.test.js',
            'pytest -v',
            'vitest run',
            'docker build .',
            'kubectl get pods',
            'terraform plan',
            'terraform apply -auto-approve',
        ]) {
            assert.equal(shouldAutoCompressCommand(wrap), true, `Noisy command should auto-compress: ${wrap}`);
        }
    });

    it('runExecCommand separates stdout/stderr in --raw, bypasses small outputs, and uses 0o700/0o600 per-user spill dir', async () => {
        const tmp = mkdtempSync(join(tmpdir(), 'plexer-exec-v34-'));
        const prevTmp = process.env.TMPDIR;
        process.env.TMPDIR = tmp;
        try {
            // 1. --raw keeps stdout and stderr separate
            let rawOut = '';
            let rawErr = '';
            const rawRes = await runExecCommand(
                ['--raw', '--', process.execPath, '-e', 'process.stdout.write("OUT\\n"); process.stderr.write("ERR\\n");'],
                { out: (s) => { rawOut += s; }, err: (s) => { rawErr += s; } },
            );
            assert.equal(rawRes.exitCode, 0);
            assert.equal(rawOut, 'OUT\n');
            assert.equal(rawErr, 'ERR\n');

            // 2. Output <= 6144B and <= 80 lines bypasses compression & spill completely
            let smallOut = '';
            const smallRes = await runExecCommand(
                ['--', process.execPath, '-e', 'for (let i = 0; i < 60; i++) console.log("line_" + i + "_" + "a".repeat(60));'],
                { out: (s) => { smallOut += s; }, err: () => {} },
            );
            assert.equal(smallRes.exitCode, 0);
            assert.equal(smallRes.bypassed, true);
            assert.equal(smallOut.includes('plexer-exec-logs'), false);

            // 3. Large noisy output spills into per-user 0o700 dir with 0o600 file permissions
            let bigOut = '';
            const bigRes = await runExecCommand(
                ['--max-bytes', '1800', '--', process.execPath, '-e', 'for (let i = 0; i < 250; i++) console.log("row_" + i + "_" + "z".repeat(45));'],
                { out: (s) => { bigOut += s; }, err: () => {} },
            );
            assert.equal(bigRes.exitCode, 0);
            const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
            const expectedDir = join(tmp, `plexer-exec-logs-${uid}`);
            assert.equal(existsSync(expectedDir), true, `Expected per-user spill dir ${expectedDir}`);
            if (process.platform !== 'win32') {
                assert.equal(statSync(expectedDir).mode & 0o777, 0o700, 'Spill dir must have 0o700 permissions');
                const m = /saved:\s+(\S+\.log)/.exec(bigOut);
                assert.ok(m, `Expected spill path hint in output:\n${bigOut}`);
                assert.equal(statSync(m[1]).mode & 0o777, 0o600, 'Spill file must have 0o600 permissions');
            }
        } finally {
            if (prevTmp === undefined) delete process.env.TMPDIR;
            else process.env.TMPDIR = prevTmp;
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('plexer batch resolves search/refs/deps aliases, supports dossier, and invalidates seenSpans after patch', async () => {
        assert.deepEqual(
            decodeBatchPayload(['search foo ;; refs bar ;; deps baz']),
            [['grep', 'foo'], ['callers', 'bar'], ['callees', 'baz']],
        );
        assert.deepEqual(
            decodeBatchPayload([JSON.stringify(['search foo', 'refs bar', 'deps baz'])]),
            [['grep', 'foo'], ['callers', 'bar'], ['callees', 'baz']],
        );

        const repo = mkdtempSync(join(tmpdir(), 'plexer-batch-v34-'));
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }));
            writeFileSync(
                join(repo, 'src', 'calc.js'),
                'export function helperAdd(a, b) {\n    return a + b;\n}\nexport function computeTotal(x, y) {\n    return helperAdd(x, y);\n}\n',
            );
            await buildGraph(repo, { force: true });

            // Batch with search/refs/deps aliases + dossier (no --no-refresh error!)
            const aliasRes = await runCliCaptured(
                ['batch', 'search helperAdd ;; refs helperAdd ;; deps computeTotal ;; dossier'],
                { cwd: repo },
            );
            assert.equal(aliasRes.exitCode, 0, `batch failed: ${aliasRes.stderr}`);
            assert.equal(aliasRes.stderr.includes('unknown option'), false, `Unexpected option error: ${aliasRes.stderr}`);
            assert.ok(aliasRes.stdout.includes('helperAdd'));

            // Batch patch invalidates sessionCache seenSpans so subsequent read shows fresh code
            const sid = `batch-patch-${Date.now()}`;
            const sessionCache = new Map([[sid, { ...emptyAgySession(), seenSpans: { 'src/calc.js': [[1, 6]] } }]]);
            const patchRes = await runCliCaptured(
                ['--session', sid, 'batch', 'patch src/calc.js:helperAdd -b "export function helperAdd(a, b) {\n    return a + b + 1;\n}" ;; read src/calc.js:L1-L6'],
                { cwd: repo, sessionId: sid, sessionCache },
            );
            assert.equal(patchRes.exitCode, 0, `batch patch+read failed: ${patchRes.stderr}`);
            assert.ok(patchRes.stdout.includes('a + b + 1'), `Expected updated code in batch read, got:\n${patchRes.stdout}`);
            assert.equal(patchRes.stdout.includes('[seen:'), false, 'Post-patch read must not return stale [seen:] placeholder');

            // exec passThroughOptions forwards child flags like --version verbatim
            const execRes = await runCliCaptured(['exec', '--raw', process.execPath, '--version'], { cwd: repo });
            assert.equal(execRes.exitCode, 0, `exec failed: ${execRes.stderr}`);
            assert.match(execRes.stdout.trim(), /^v\d+\.\d+/);

            // map --since option is accepted cleanly
            const mapRes = await runCliCaptured(['map', '--since', '30.days'], { cwd: repo });
            assert.equal(mapRes.exitCode, 0, `map --since failed: ${mapRes.stderr}`);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('resetSessionForCompaction clears warnedReadKeys and lastWarnedReadKey', () => {
        const st = emptyAgySession();
        st.warnedReadKeys = ['src/a.js:1-100', 'src/b.js:1-50'];
        st.lastWarnedReadKey = 'src/b.js:1-50';
        st.blockedReadKeys = ['src/a.js:1-100'];
        st.lastBlockedReadKey = 'src/a.js:1-100';
        resetSessionForCompaction(st);
        assert.deepEqual(st.warnedReadKeys, []);
        assert.equal(st.lastWarnedReadKey, null);
        assert.deepEqual(st.blockedReadKeys, []);
        assert.equal(st.lastBlockedReadKey, null);
    });

    it('plexerd preserves replacement socket ownership on drain and bumps child editGen on invalidate', { skip: process.platform === 'win32' && 'POSIX only' }, async () => {

        const tmp = mkdtempSync(join(tmpdir(), 'plexer-daemon-v34-'));
        const sockPath = join(tmp, 'd.sock');
        let d1 = null;
        let d2 = null;
        try {
            d1 = await startDaemon({ socketPath: sockPath, idleTimeoutMs: 15_000 });
            const childRepo = join(tmp, 'child-a');
            mkdirSync(join(childRepo, 'src'), { recursive: true });
            writeFileSync(join(childRepo, 'src', 'a.js'), 'export const x = 1;\n');
            await buildGraph(childRepo, { force: true });

            // Set exec cache for childRepo, then invalidate with children -> must bump child editGen and evict cache
            await sendDaemonRpc(sockPath, {
                id: 1, type: 'exec_cache_set', repoRoot: childRepo, cmd: 'npm test',
                value: { exitCode: 0, text: 'PASS', rawBytes: 4 },
            });
            const beforeInv = await sendDaemonRpc(sockPath, {
                id: 2, type: 'exec_cache_get', repoRoot: childRepo, cmd: 'npm test', ttlMs: 60_000,
            });
            assert.equal(beforeInv.hit?.text, 'PASS');

            await sendDaemonRpc(sockPath, { id: 3, type: 'invalidate', repoRoot: tmp, children: ['child-a'] });
            const afterInv = await sendDaemonRpc(sockPath, {
                id: 4, type: 'exec_cache_get', repoRoot: childRepo, cmd: 'npm test', ttlMs: 60_000,
            });
            assert.equal(afterInv.hit, null, 'invalidate(children) must bump child editGen and evict child execCache');

            // Drain d1, bind d2 at the exact same socketPath, then close d1 -> d2 socket must survive!
            await sendDaemonRpc(sockPath, { id: 5, type: 'shutdown' });
            d2 = await startDaemon({ socketPath: sockPath, idleTimeoutMs: 15_000 });
            assert.equal(d2.alreadyRunning, false);
            await d1.close();
            d1 = null;
            assert.equal(existsSync(sockPath), true, 'Drained daemon close must NOT unlink replacement daemon socket');
            const pingD2 = await sendDaemonRpc(sockPath, { id: 6, type: 'ping' });
            assert.equal(pingD2.ok, true);
        } finally {
            if (d1) await d1.close();
            if (d2) await d2.close();
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
