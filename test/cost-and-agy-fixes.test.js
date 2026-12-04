import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { createRequire } from 'node:module';

import { buildGraph } from '../src/graph/build.js';
import { invalidateGraphCaches, loadGraphCached } from '../src/context/graph-store.js';
import { startDaemon } from '../src/daemon/plexerd.js';
import { sendDaemonRpc } from '../src/daemon/socket-path.js';
import { classifyExecFilterKind, compressCommandOutput } from '../src/exec/compress.js';
import { filterGenericOutput } from '../src/exec/filters/generic.js';
import { pruneExecSpillLogs, runExecCommand } from '../src/exec/run.js';
import { normalizeLuauForParse } from '../src/graph/luau/normalize.js';
import { checkSyntaxDeltaSync, inspectSyntaxErrors } from '../src/util/ast-guard.js';
import { closeUnclosedFence, truncateFenceSafeBytes } from '../src/util/truncate.js';
import { formatRetrieval } from '../src/claude/format.js';
import * as claudeFormat from '../src/claude/format.js';
import { hooksShim } from '../src/claude/shim-template.js';
import { emptyAgySession, agySessionPath, readAgySession, resetSessionForCompaction, writeAgySession } from '../src/agy/session.js';
import { detectCompactionReset, mergeSpan } from '../src/agy/spans.js';
import { rewriteChainedPlexerCommand, rewriteSingleNpxPlexerCommand } from '../src/agy/pre-tool.js';
import { rewriteShellExplorationCommand } from '../src/agy/shell-rewrite.js';
import { evaluateCompactionCliffGuard, formatWorkingSetAnchor, recordWorkingSetEdit } from '../src/agy/working-set.js';
import { checkSwarmEditCollision } from '../src/agy/swarm-sync.js';
import { buildAgyContextGraph } from '../src/agy/context-graph.js';
import { parseAgyTranscript } from '../src/hosts/engine/agy-transcript.js';
import { buildMidLoopHint, fitAgyEphemeral } from '../src/hosts/engine/agy-context.js';
import { handleAgyPreInvocation, handleTurn0Hook, resetCompactSessionState } from '../src/hosts/engine/turn0.js';
import { handleAgyPostEdit, handleAgyPostTool, handleHostPostTool } from '../src/hosts/engine/post-tool.js';
import { buildCorpusVocab } from '../src/hosts/engine/prompt/vocab.js';
import { globalSetupTargets, runGlobalSetup } from '../src/hosts/setup.js';
import { installAntigravitySkill } from '../src/hosts/antigravity.js';
import { codeModeMcpInstructions, mcpInstructions } from '../src/mcp/instructions.js';
import { inlineSource } from '../src/ask/source-inline.js';

const require = createRequire(import.meta.url);
const ipc = require('../src/daemon/ipc.cjs');
const REPO_ROOT = resolve(import.meta.dirname, '..');

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

describe('P0 Cost, Daemon, Exec, Search Rewrite & Luau Fixes', () => {
    it('forwards AUTO_ELIGIBLE_RE commands, shell-edit verbs, and middleware envFlags through plexer-hook-run.sh socat fast path', async () => {
        if (process.platform === 'win32') return;
        const hasTools = spawnSync('sh', ['-c', 'command -v socat >/dev/null 2>&1 && command -v jq >/dev/null 2>&1']).status === 0;
        if (!hasTools) return;

        const tmp = makeTempDir('plexer-hook-sh-');
        const sockPath = join(tmp, 'mock-plexerd.sock');
        const received = [];
        const server = createServer((conn) => {
            let buf = '';
            conn.on('data', (chunk) => {
                buf += chunk.toString('utf8');
                const nl = buf.indexOf('\n');
                if (nl !== -1) {
                    const msg = JSON.parse(buf.slice(0, nl));
                    received.push(msg);
                    conn.end(`${JSON.stringify({ id: msg.id, ok: true, version: msg.version, stdout: '{"decision":"allow"}' })}\n`);
                }
            });
        });
        await new Promise((r) => server.listen(sockPath, r));

        try {
            const runnerPath = join(REPO_ROOT, 'bin', 'plexer-hook-run.sh');
            const clientPath = join(REPO_ROOT, 'bin', 'plexer-hook-client.cjs');
            const env = {
                ...process.env,
                PLEXER_DAEMON_SOCK: sockPath,
                PLEXER_NO_DAEMON: '0',
                PLEXER_NO_SOCAT: '0',
                PLEXER_NO_EXEC_COMPRESS: '1',
                PLEXER_NO_SYNTAX_GUARD: '1',
                PLEXER_NO_COMPACT_GUARD: '1',
                PLEXER_NO_DOSSIER: '1',
                PLEXER_NO_TURN2_STARVATION: '1',
                PLEXER_NO_ANTI_DOUBLE_PAY: '1',
                PLEXER_NO_EXEC_CACHE: '1',
                PLEXER_TERSE: '1',
                PLEXER_EXEC_MAX_BYTES: '4096',
                PLEXER_COMPACT_WARN_TOKENS: '125000',
            };
            delete env.PLEXER_TEST_STDIN;
            delete env.AGENT_HOOK_NODE;

            const runRunnerAsync = (payloadStr) => new Promise((resolveRun) => {
                const child = spawn('sh', [runnerPath, clientPath, 'agy-pre-tool'], {
                    env,
                    stdio: ['pipe', 'pipe', 'pipe'],
                });
                let stdout = '';
                let stderr = '';
                child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
                child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
                child.on('close', (status) => resolveRun({ status, stdout, stderr }));
                child.stdin.end(payloadStr);
            });

            // Commands that MUST delegate (not fast-bypassed to allow)
            for (const cmd of [
                'npm test',
                'pytest tests/',
                'pyright src/',
                'flake8 src/',
                'git diff',
                'git show HEAD',
                'rg foo src',
                'perl -pi -e "s/a/b/" src/x.js',
                'ruby -e "File.write(\'x\', \'y\')"',
                'awk "{print}" src/x.js',
                'echo hi > src/x.js',
                'echo hi >> src/x.js',
                'tee src/x.js',
            ]) {
                const beforeCount = received.length;
                const payload = JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: cmd } } });
                const res = await runRunnerAsync(payload);
                assert.equal(res.status, 0, `cmd "${cmd}" failed: ${res.stderr}`);
                assert.equal(received.length, beforeCount + 1, `expected "${cmd}" to delegate to daemon instead of fast-allow`);
            }

            // Verify middleware env flags were forwarded over socat fast-path
            const lastFlags = received[received.length - 1].envFlags;
            assert.equal(lastFlags.noExecCompress, true);
            assert.equal(lastFlags.noSyntaxGuard, true);
            assert.equal(lastFlags.noCompactGuard, true);
            assert.equal(lastFlags.noDossier, true);
            assert.equal(lastFlags.noTurn2Starvation, true);
            assert.equal(lastFlags.noAntiDoublePay, true);
            assert.equal(lastFlags.noExecCache, true);
            assert.equal(lastFlags.terse, true);
            assert.equal(lastFlags.execMaxBytes, 4096);
            assert.equal(lastFlags.compactWarnTokens, 125000);

            // Trivial & non-auto-wrapped commands fast-bypass without touching daemon
            for (const fastCmd of ['echo hello-world', 'git status', 'git branch', 'ls -la src']) {
                const beforeFast = received.length;
                const resFast = await runRunnerAsync(
                    JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: fastCmd } } }),
                );
                assert.equal(resFast.status, 0, `fast cmd "${fastCmd}" failed: ${resFast.stderr}`);
                assert.equal(received.length, beforeFast, `"${fastCmd}" should fast-bypass without touching daemon`);
            }
        } finally {
            server.close();
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('strips all PLEXER_* env vars except PLEXER_DAEMON_SOCK and PLEXER_DEBUG via shared ipc helper', () => {
        const clean = ipc.buildCleanDaemonEnv('/tmp/test.sock', {
            pkgRoot: '/tmp/pkg',
            env: {
                PATH: '/usr/bin',
                PLEXER_DAEMON_SOCK: '/old.sock',
                PLEXER_DEBUG: '1',
                PLEXER_NO_EXEC_COMPRESS: '1',
                PLEXER_NO_SYNTAX_GUARD: '1',
                PLEXER_TERSE: '1',
                PLEXER_SESSION_ID: 'sess-1',
                PLEXER_CUSTOM_FLAG: 'poison',
                ANTIGRAVITY_SIDECAR_WEB_PORT: '9999',
                CLAUDE_PROJECT_DIR: '/tmp/c',
                GEMINI_API_KEY: 'secret',
            },
        });
        assert.equal(clean.PLEXER_DAEMON_SOCK, '/tmp/test.sock');
        assert.equal(clean.PLEXER_DEBUG, '1');
        assert.equal(clean.PATH, '/usr/bin');
        assert.equal(clean.PLUGIN_ROOT, '/tmp/pkg');
        assert.equal(clean.PLEXER_NO_EXEC_COMPRESS, undefined);
        assert.equal(clean.PLEXER_NO_SYNTAX_GUARD, undefined);
        assert.equal(clean.PLEXER_TERSE, undefined);
        assert.equal(clean.PLEXER_SESSION_ID, undefined);
        assert.equal(clean.PLEXER_CUSTOM_FLAG, undefined);
        assert.equal(clean.ANTIGRAVITY_SIDECAR_WEB_PORT, undefined);
        assert.equal(clean.CLAUDE_PROJECT_DIR, undefined);
        assert.equal(clean.GEMINI_API_KEY, undefined);

        const sidecarEnv = {
            ANTIGRAVITY_SIDECAR_WEB_PORT: '1234',
            PLEXER_DAEMON_SOCK: '/tmp/s.sock',
            PLEXER_DEBUG: '1',
            PLEXER_NO_EXEC_COMPRESS: '1',
        };
        ipc.stripPoisonedDaemonEnv(sidecarEnv, { keepSidecarEnv: true });
        assert.equal(sidecarEnv.ANTIGRAVITY_SIDECAR_WEB_PORT, '1234');
        assert.equal(sidecarEnv.PLEXER_DAEMON_SOCK, '/tmp/s.sock');
        assert.equal(sidecarEnv.PLEXER_DEBUG, '1');
        assert.equal(sidecarEnv.PLEXER_NO_EXEC_COMPRESS, undefined);
    });

    it('fixes plexerd exec_cache stamp, drift check, mergeSpan persistence, and mutating batch serialization', async () => {
        // 1. mergeSpan returns boolean reflecting whether seenSpans actually changed
        const seen = {};
        assert.equal(mergeSpan(seen, 'src/a.js', 1, 20), true);
        assert.equal(mergeSpan(seen, 'src/a.js', 5, 15), false, 'subsumed interval must return false');
        assert.equal(mergeSpan(seen, 'src/a.js', 18, 30), true, 'extending interval must return true');
        assert.deepEqual(seen['src/a.js'], [[1, 30]]);

        if (process.platform === 'win32') return;
        const repo = makeTempDir('plexer-daemon-fix-');
        const sockDir = makeTempDir('plexer-daemon-sock-');
        const sockPath = join(sockDir, 'plexerd.sock');
        const sid = `daemon-fix-${process.pid}-${Date.now()}`;
        let daemon = null;
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const fileA = join(repo, 'src', 'calc.js');
            writeFileSync(fileA, 'export function addOne(x) {\n  return x + 1;\n}\nexport function addTwo(x) {\n  return x + 2;\n}\n');
            await buildGraph(repo, { force: true });

            daemon = await startDaemon({ socketPath: sockPath, idleTimeoutMs: 15_000 });

            // 2. exec_cache_set + exec_cache_get hits when clean (no ReferenceError on join)
            const setRes = await sendDaemonRpc(sockPath, {
                id: 1, type: 'exec_cache_set', repoRoot: repo, cmd: 'npm test',
                value: { exitCode: 0, text: 'PASS', rawBytes: 4 },
            });
            assert.equal(setRes.ok, true);
            const hit1 = await sendDaemonRpc(sockPath, {
                id: 2, type: 'exec_cache_get', repoRoot: repo, cmd: 'npm test', ttlMs: 60_000,
            });
            assert.equal(hit1.ok, true);
            assert.deepEqual(hit1.hit, { exitCode: 0, text: 'PASS', rawBytes: 4 });

            // 3. CLI `read` through daemon persists seenSpans to disk because mergeSpan returns true
            const readRes = await sendDaemonRpc(sockPath, {
                id: 3, type: 'cli', argv: ['read', 'src/calc.js:L1-L3', '--session', sid], cwd: repo, sessionId: sid,
            });
            assert.equal(readRes.exitCode, 0, readRes.stderr);
            const persisted = readAgySession(sid);
            assert.ok(Array.isArray(persisted.seenSpans['src/calc.js']), 'daemon CLI read must persist seenSpans to disk');

            // 4. Mutating `batch` (`patch`) runs safely and modifies file on disk
            const patchBatch = await sendDaemonRpc(sockPath, {
                id: 4, type: 'cli',
                argv: ['batch', 'patch src/calc.js:addOne --body "export function addOne(x) { return x + 10; }"'],
                cwd: repo, sessionId: sid,
            });
            assert.equal(patchBatch.exitCode, 0, patchBatch.stderr);
            assert.match(readFileSync(fileA, 'utf8'), /x \+ 10/);

            // 5. After mutating file on disk, exec_cache_get must miss (invalidated & drifted)
            const hitAfterEdit = await sendDaemonRpc(sockPath, {
                id: 5, type: 'exec_cache_get', repoRoot: repo, cmd: 'npm test', ttlMs: 60_000,
            });
            assert.equal(hitAfterEdit.hit, null, 'exec_cache_get must miss after file drift');
        } finally {
            if (daemon) await daemon.close();
            rmSync(agySessionPath(sid), { force: true });
            rmSync(repo, { recursive: true, force: true });
            rmSync(sockDir, { recursive: true, force: true });
        }
    });

    it('classifies compound exec tail commands, guards piped find listings, appends spillHint once, and prunes stale spill logs', async () => {
        // Compound command tail classification
        assert.equal(classifyExecFilterKind('env -C repo pytest tests/'), 'tests');
        assert.equal(classifyExecFilterKind('cd repo && npm test'), 'tests');
        assert.equal(classifyExecFilterKind('npm run lint && npm test'), 'tests');
        assert.equal(classifyExecFilterKind('cd repo && eslint src/'), 'lint');
        assert.equal(classifyExecFilterKind('cd repo && git diff --stat'), 'git');
        assert.equal(classifyExecFilterKind('cd repo && npm test | grep fail'), 'generic');
        assert.equal(classifyExecFilterKind('node -e "console.log(\'pytest\')"'), 'generic');

        // Piped find must NOT trigger directory-listing grouping
        const fakeWcLines = Array.from({ length: 80 }, (_, i) => `  ${i + 10} src/dir_${i % 5}/file_${i}.js`).join('\n');
        const pipedRes = filterGenericOutput('find src -type f | sort | xargs wc -l', fakeWcLines, { maxBytes: 8000 });
        assert.doesNotMatch(pipedRes.text, /\[plexer exec · listing ·/);

        // No spill file created when output is small/untruncated
        const spillTmp = makeTempDir('plexer-spill-test-');
        const prevTmp = process.env.TMPDIR;
        process.env.TMPDIR = spillTmp;
        try {
            let smallOut = '';
            const rSmall = await runExecCommand(['--', process.execPath, '-e', 'console.log("tiny-ok")'], {
                out: (s) => { smallOut += s; },
                err: () => {},
            });
            assert.equal(rSmall.exitCode, 0);
            assert.doesNotMatch(smallOut, /saved:/);
            assert.equal(existsSync(join(spillTmp, 'plexer-exec-logs')), false);

            // Spill log auto-pruning: >24h old removed and >50 newest capped at 50
            const logDir = join(spillTmp, 'plexer-exec-logs');
            mkdirSync(logDir, { recursive: true });
            const oldFile = join(logDir, 'exec-old000000001.log');
            writeFileSync(oldFile, 'stale');
            const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000);
            utimesSync(oldFile, twoDaysAgo, twoDaysAgo);
            for (let i = 0; i < 55; i++) {
                const f = join(logDir, `exec-${String(i).padStart(12, '0')}.log`);
                writeFileSync(f, `log ${i}`);
                const t = new Date(Date.now() - (60 - i) * 1000);
                utimesSync(f, t, t);
            }
            pruneExecSpillLogs(logDir);
            assert.equal(existsSync(oldFile), false, 'files older than 24h must be pruned');
            const remaining = spawnSync('ls', [logDir], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
            assert.equal(remaining.length, 50, 'pruneExecSpillLogs must keep at most 50 newest logs');

            // Direct compressCommandOutput with spillPath appends spillHint cleanly once even when test filter collapsed passing lines
            const passLines = Array.from({ length: 120 }, (_, i) => `✔ test_case_${i} (1ms)`).concat(['ℹ tests 120', 'ℹ pass 120']).join('\n');
            const comp = compressCommandOutput('node --test', passLines, { exitCode: 0, maxBytes: 4000, spillPath: '/tmp/test.log' });
            const matches = comp.text.match(/\/tmp\/test\.log/g) || [];
            assert.equal(matches.length, 1, 'spillHint should appear exactly once');
        } finally {
            if (prevTmp === undefined) delete process.env.TMPDIR;
            else process.env.TMPDIR = prevTmp;
            rmSync(spillTmp, { recursive: true, force: true });
        }
    });

    it('fixes antiDoublePayTurn0 crux regex, bounds pinned formatRetrieval cap, and caps handleTurn0Hook outer output', async () => {
        const repo = makeTempDir('plexer-adp-');
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const bigBody = Array.from({ length: 130 }, (_, i) => `  const step_${i} = x + ${i};`).join('\n');
            writeFileSync(join(repo, 'src', 'a.js'), `export function primaryFn(x) {\n  return x + 1;\n}\nexport function secondaryBig(x) {\n${bigBody}\n  return step_129;\n}\n`);
            await buildGraph(repo, { force: true });
            const graph = loadGraphCached(join(repo, 'plexer'));

            const makeHits = () => [
                { kind: 'function', title: 'primaryFn · function', pointer: 'src/a.js:L1-L3', score: 0.95 },
                { kind: 'function', title: 'secondaryBig · function', pointer: 'src/a.js:L4-L136', score: 0.9 },
            ];
            const hitsOn = makeHits();
            inlineSource(repo, hitsOn, graph, false, 'primaryFn secondaryBig', {
                geminiProfile: true, editEnvelope: true, maxHitsToInline: 3, maxSourceBytes: 3600, antiDoublePay: true,
            });
            assert.equal(hitsOn[1].code, undefined, 'antiDoublePay must drop heavily truncated secondary excerpt matching crux marker');

            const hitsOff = makeHits();
            inlineSource(repo, hitsOff, graph, false, 'primaryFn secondaryBig', {
                geminiProfile: true, editEnvelope: true, maxHitsToInline: 3, maxSourceBytes: 3600, antiDoublePay: false,
            });
            assert.ok(typeof hitsOff[1].code === 'string' && hitsOff[1].code.length > 0, 'disabling antiDoublePay preserves secondary excerpt');

            // formatRetrieval must apply a finite bounded cap even when hasPinned is true
            const hugeBlock = Array.from({ length: 120 }, (_, i) => `${i + 1}: const line_${i} = "${'a'.repeat(50)}";`).join('\n');
            const rendered = formatRetrieval({
                confidenceTier: 'high',
                hits: [
                    { kind: 'function', title: 'pinnedA · function (named in prompt)', pointer: 'src/a.js:L1-L120', pinned: true, code: hugeBlock },
                    { kind: 'function', title: 'pinnedB · function (named in prompt)', pointer: 'src/b.js:L1-L120', pinned: true, code: hugeBlock },
                    { kind: 'function', title: 'rankedC · function', pointer: 'src/c.js:L1-L120', code: hugeBlock },
                ],
            }, 4, { geminiProfile: false });
            assert.ok(Buffer.byteLength(rendered, 'utf8') < 9000, `pinned retrieval must stay bounded, got ${Buffer.byteLength(rendered, 'utf8')}B`);
            assert.match(rendered, /pinnedA/, 'primary pinned hit stays intact');

            // handleTurn0Hook enforces a 12KB outer cap across Claude/Codex/Gemini/Cursor
            const sidCap = `cap-${process.pid}-${Date.now()}`;
            try {
                writeAgySession(sidCap, {
                    ...emptyAgySession(),
                    pendingBlastRadius: 'B'.repeat(16000),
                });
                const cappedRaw = await handleTurn0Hook('claude', {
                    session_id: sidCap,
                    cwd: repo,
                    prompt: 'Inspect `primaryFn` in src/a.js',
                }, { captureStdout: true });
                const cappedCtx = JSON.parse(cappedRaw)?.hookSpecificOutput?.additionalContext || '';
                assert.ok(cappedCtx.length > 0 && cappedCtx.length <= 12000, `handleTurn0Hook must cap outer payload <=12000 chars, got ${cappedCtx.length}`);
            } finally {
                rmSync(agySessionPath(sidCap), { force: true });
            }
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('adds view/batch to pre-tool subcommands and rewrites repo grep even when package.json or .json exists', async () => {
        const sid = 'sess-view-batch';
        const rwView = rewriteSingleNpxPlexerCommand('plexer view src/a.js', sid);
        assert.match(String(rwView || ''), /--session sess-view-batch/);
        const rwBatch = rewriteSingleNpxPlexerCommand('plexer batch "ask foo ;; read src/a.js:L1-L5"', sid);
        assert.match(String(rwBatch || ''), /--session sess-view-batch/);
        const chained = rewriteChainedPlexerCommand('plexer view src/a.js && plexer callers foo', sid);
        assert.match(String(chained || ''), /_batch/);

        const repo = makeTempDir('plexer-grep-rw-');
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            mkdirSync(join(repo, 'docs'), { recursive: true });
            writeFileSync(join(repo, 'package.json'), '{"name":"demo"}\n');
            writeFileSync(join(repo, 'src', 'auth.js'), 'export function verifyToken(t) { return Boolean(t); }\n');
            writeFileSync(join(repo, 'src', 'config.json'), '{"verifyToken":true}\n');
            writeFileSync(join(repo, 'docs', 'guide.md'), '# Guide mentioning verifyToken\n');
            await buildGraph(repo, { force: true });

            const rwRoot = rewriteShellExplorationCommand('rg verifyToken', { repoRoot: repo, sessionId: sid });
            assert.match(String(rwRoot || ''), /plexer(?:\.js['"]?)?\s+grep\s+verifyToken/, 'root grep must rewrite even with package.json present');
            const rwSrc = rewriteShellExplorationCommand('grep -rn verifyToken src', { repoRoot: repo, sessionId: sid });
            assert.match(String(rwSrc || ''), /plexer(?:\.js['"]?)?\s+grep\s+verifyToken\s+--in\s+src/, 'src grep must rewrite even with src/config.json present');

            // Explicit non-code globs / non-code file / unindexed dir must still bypass
            assert.equal(rewriteShellExplorationCommand("grep -rn --include='*.md' verifyToken .", { repoRoot: repo }), null);
            assert.equal(rewriteShellExplorationCommand("rg -g '*.json' verifyToken", { repoRoot: repo }), null);
            assert.equal(rewriteShellExplorationCommand('rg verifyToken docs/guide.md', { repoRoot: repo }), null);
            assert.equal(rewriteShellExplorationCommand('rg verifyToken docs', { repoRoot: repo }), null);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('normalizes Luau 2026 const declarations byte-exactly and avoids false post-edit syntax-guard warnings on pre-existing errors', async () => {
        const modernLuau = [
            '-- const ignoredInComment = 1',
            'const msg = "const ignoredInString = 2"',
            'const count: number = 42',
            'const a, b = 1, 2',
            '@native',
            'const function compute(x: number): number',
            '    if x > 0 then const y = x + 1; return y end',
            '    return x',
            'end',
            'type Box = { read value: number, write tag: string }',
            'local tbl = { const = 1 }',
            'local v = tbl.const',
            'return compute(count) + v',
        ].join('\n') + '\n';

        const norm = normalizeLuauForParse(modernLuau);
        assert.equal(norm.length, modernLuau.length, 'Luau const/@native/read/write normalization must preserve exact byte length');
        assert.match(norm, /^-- const ignoredInComment = 1$/m);
        assert.match(norm, /"const ignoredInString = 2"/);
        assert.match(norm, /local tbl = \{ const = 1 \}/);
        assert.match(norm, /local v = tbl\.const/);
        assert.match(norm, /^local function compute/m);
        assert.match(norm, /^local count: number = 42$/m);

        const parsed = await inspectSyntaxErrors('src/mod.luau', modernLuau);
        assert.ok(parsed !== null, 'Luau WASM grammar must parse');
        assert.equal(parsed.errorCount, 0, `Modern Luau must parse with 0 errors, got ${JSON.stringify(parsed)}`);

        // Delta syntax guard suppresses pre-existing errors & no-ops, warns on newly introduced errors
        const brokenBefore = 'export function broken(x) { return (((x; }\nexport const ok = 1;\n';
        const stillBrokenAfter = 'export function broken(x) { return (((x; }\nexport const ok = 2;\n';
        const cleanBefore = 'export function fine(x) { return x + 1; }\n';
        const newlyBrokenAfter = 'export function fine(x) { return (((x; }\n';

        await inspectSyntaxErrors('src/sample.js', cleanBefore); // warm JS grammar
        assert.equal(checkSyntaxDeltaSync('src/sample.js', brokenBefore, stillBrokenAfter).ok, true, 'pre-existing error delta <= 0 must be ok');
        assert.equal(checkSyntaxDeltaSync('src/sample.js', cleanBefore, newlyBrokenAfter).ok, false, 'newly introduced error delta > 0 must fail');

        const repo = makeTempDir('plexer-sg-post-');
        const sid = `sg-${process.pid}-${Date.now()}`;
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const jsFile = join(repo, 'src', 'mod.js');
            writeFileSync(jsFile, stillBrokenAfter);
            await buildGraph(repo, { force: true });

            const outPreExisting = handleHostPostTool('claude', {
                session_id: sid,
                cwd: repo,
                tool_name: 'Edit',
                tool_input: { file_path: jsFile, old_string: 'export const ok = 1;', new_string: 'export const ok = 2;' },
            }, { captureStdout: true });
            assert.doesNotMatch(outPreExisting, /syntax guard/, 'pre-existing parse error must not trigger syntax guard');

            writeFileSync(jsFile, newlyBrokenAfter);
            const outIntroduced = handleHostPostTool('claude', {
                session_id: sid,
                cwd: repo,
                tool_name: 'Edit',
                tool_input: { file_path: jsFile, old_string: 'export function fine(x) { return x + 1; }', new_string: 'export function fine(x) { return (((x; }' },
            }, { captureStdout: true });
            assert.match(outIntroduced, /syntax guard/, 'newly introduced parse error must trigger syntax guard');
        } finally {
            rmSync(agySessionPath(sid), { force: true });
            rmSync(repo, { recursive: true, force: true });
        }
    });
});

describe('P1/P2 AGY Unification, Multi-Harness Parity & Anti-Bloat', () => {
    it('unifies compaction reset across spans, CHECKPOINT transcript, and turn0 while preserving workingSet', () => {
        const empty = emptyAgySession();
        assert.equal('nudges' in empty, false, 'dead nudges field removed from emptyAgySession');
        assert.equal(empty.compactWarnStage, null);
        assert.equal(empty.postCompactWorkingSetReady, false);
        assert.equal(empty.terseEmitted, false);
        assert.equal(empty.dossierEmitted, false);
        assert.equal(empty.lastContextTokens, 0);

        // CHECKPOINT resets compactWarnStage/terseEmitted/dossierEmitted and sets postCompactWorkingSetReady
        const txDir = makeTempDir('plexer-ckpt-');
        try {
            const txPath = join(txDir, 'transcript.jsonl');
            writeFileSync(txPath, [
                JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 155000, cache_read_tokens: 130000 }),
                JSON.stringify({ step_index: 2, type: 'CHECKPOINT', source: 'SYSTEM', content: 'compact' }),
            ].join('\n') + '\n');
            const st = emptyAgySession();
            recordWorkingSetEdit(st, 'src/router.js', 'routeReq');
            st.compactWarnStage = 'warn';
            st.terseEmitted = true;
            st.dossierEmitted = true;
            st.emittedBlastFiles = ['src/router.js'];

            parseAgyTranscript(txPath, st);
            assert.equal(st.compactWarnStage, null);
            assert.equal(st.terseEmitted, false);
            assert.equal(st.dossierEmitted, false);
            assert.equal(st.postCompactWorkingSetReady, true);
            assert.deepEqual(st.workingSet.editedFiles, ['src/router.js']);

            // detectCompactionReset delegates to resetSessionForCompaction too
            st.compactWarnStage = 'urgent';
            st.terseEmitted = true;
            st.lastInitialNumSteps = 20;
            assert.equal(detectCompactionReset(st, { initialNumSteps: 4 }), true);
            assert.equal(st.compactWarnStage, null);
            assert.equal(st.terseEmitted, false);
            assert.equal(st.postCompactWorkingSetReady, true);

            resetCompactSessionState(null, null, st);
            assert.equal(st.postCompactWorkingSetReady, true);
        } finally {
            rmSync(txDir, { recursive: true, force: true });
        }
    });

    it('wires workingSet checks, symbol names, swarm/context-graph tracking, live transcript metrics, and Claude cliff guard', async () => {
        const repo = makeTempDir('plexer-ws-wire-');
        const appData = makeTempDir('plexer-app-');
        const sid = `ws-${process.pid}-${Date.now()}`;
        const workerSid = `ws-worker-${process.pid}-${Date.now()}`;
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const svcPath = join(repo, 'src', 'service.js');
            writeFileSync(svcPath, 'export function processOrder(id) {\n  const x = id + 1;\n  return x;\n}\n');
            await buildGraph(repo, { force: true });

            // 1. Body edit records rel + symbolName into workingSet (no signature change -> emittedBlastFiles stays empty)
            handleAgyPostTool({
                conversationId: sid,
                workspacePaths: [repo],
                toolCall: {
                    name: 'edit_file',
                    args: { Path: svcPath, StartLine: 2, Target: '  const x = id + 1;', Replacement: '  const x = id + 2;' },
                },
            }, { captureStdout: true });
            const afterEdit = readAgySession(sid);
            assert.deepEqual(afterEdit.workingSet?.editedFiles, ['src/service.js']);
            assert.deepEqual(afterEdit.workingSet?.symbols, ['processOrder']);

            // 2. Shell test run (including plexer exec --b64 wrapper) calls recordWorkingSetCheck
            const b64 = Buffer.from('npm test', 'utf8').toString('base64');
            handleAgyPostTool({
                conversationId: sid,
                workspacePaths: [repo],
                toolCall: { name: 'run_command', args: { CommandLine: `plexer exec --b64 ${b64}` }, exitCode: 1 },
            }, { captureStdout: true });
            const afterCheck = readAgySession(sid);
            assert.equal(afterCheck.workingSet?.lastCheck?.cmd, 'npm test');
            assert.equal(afterCheck.workingSet?.lastCheck?.exitCode, 1);
            assert.match(formatWorkingSetAnchor(afterCheck), /processOrder.*`npm test` \(exit 1\)/);

            // 3. Swarm collision & context-graph recognize workingSet.editedFiles even when emittedBlastFiles is empty
            const swarmDir = join(appData, 'brain', sid, '.system_generated', 'swarm');
            mkdirSync(swarmDir, { recursive: true });
            writeFileSync(join(swarmDir, 'members.json'), JSON.stringify({
                title: 'test-swarm',
                members: { workerA: { role: 'worker', conversation_id: workerSid, state: 'active' } },
            }));
            const workerState = emptyAgySession();
            const collision = checkSwarmEditCollision(workerSid, repo, svcPath, workerState, { appDataDirs: [appData] });
            assert.match(String(collision || ''), /coordinator also edited src\/service\.js/);

            const ctxGraph = buildAgyContextGraph({ repoRoot: repo, sid, appDataDirs: [appData] });
            assert.ok(ctxGraph.nodes.some((n) => n.relFile === 'src/service.js' && n.type === 'changed'));

            // 4. Live transcript token capture (input_tokens delta + cache_read_tokens) + preferSessionMetrics skips disk I/O
            const txPath = join(appData, 'live-tx.jsonl');
            writeFileSync(txPath, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 12000, cache_read_tokens: 140000 }) + '\n');
            const liveState = emptyAgySession();
            parseAgyTranscript(txPath, liveState);
            assert.equal(liveState.lastContextTokens, 152000);
            assert.equal(liveState.lastCacheReadTokens, 140000);
            // Delete file to prove preferSessionMetrics does NOT touch disk
            rmSync(txPath, { force: true });
            const liveWarn = evaluateCompactionCliffGuard(liveState, txPath, { compactGuard: true, compactWarnTokens: 140_000, compactUrgentTokens: 180_000 }, { preferSessionMetrics: true });
            assert.match(String(liveWarn || ''), /152K/);

            // 5. handleTurn0Hook evaluates compaction cliff on Claude transcript_path JSONL
            const claudeTx = join(appData, 'claude-tx.jsonl');
            writeFileSync(claudeTx, JSON.stringify({
                type: 'assistant',
                message: { usage: { input_tokens: 2000, cache_read_input_tokens: 145000, cache_creation_input_tokens: 3000 } },
            }) + '\n');
            const claudeTurn0 = await handleTurn0Hook('claude', {
                session_id: `${sid}-claude`,
                cwd: repo,
                transcript_path: claudeTx,
                prompt: 'Inspect `processOrder` in src/service.js',
            }, { captureStdout: true });
            assert.match(claudeTurn0, /150K tokens.*\/compact/);
        } finally {
            rmSync(agySessionPath(sid), { force: true });
            rmSync(agySessionPath(`${sid}-claude`), { force: true });
            rmSync(repo, { recursive: true, force: true });
            rmSync(appData, { recursive: true, force: true });
        }
    });

    it('gates AGY mid-loop hints, skips redundant symbols when seen in full, fixes orientation gate, antigravity-cli setup, statusline, vocab cache, MCP code-mode, and cleanups', async () => {
        const repo = makeTempDir('plexer-p2-');
        const fakeHome = makeTempDir('plexer-home-cli-');
        const sidAgy = `p2-agy-${process.pid}-${Date.now()}`;
        const sidGem = `p2-gem-${process.pid}-${Date.now()}`;
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(join(repo, 'README.md'), '# Readme\n');
            writeFileSync(join(repo, 'src', 'leaf.js'), 'export function leafOp() {\n  return 1;\n}\n');
            writeFileSync(join(repo, 'src', 'caller.js'), 'import { leafOp } from "./leaf.js";\nexport function runLeaf() { return leafOp(); }\n');
            writeFileSync(join(repo, 'src', 'orphan.js'), 'export function alone() {\n  return 2;\n}\n');
            await buildGraph(repo, { force: true });

            // 1. AGY pendingMidLoopFile gated with isIndexedSourceFile (README.md skipped)
            handleAgyPostTool({
                conversationId: sidAgy,
                workspacePaths: [repo],
                toolCall: { name: 'read_file', args: { Path: join(repo, 'README.md'), StartLine: 1, EndLine: 5 } },
            }, { captureStdout: true });
            assert.equal(readAgySession(sidAgy).pendingMidLoopFile, null, 'README.md must not set pendingMidLoopFile');

            // 2. buildMidLoopHint omits symbols when seenSpans covers file in full (and returns null if 0 callers)
            const fullHintWithCaller = buildMidLoopHint(repo, join(repo, 'plexer'), 'src/leaf.js', { seenSpans: { 'src/leaf.js': [[1, 3]] } });
            assert.match(String(fullHintWithCaller || ''), /callers:.*runLeaf/);
            assert.doesNotMatch(String(fullHintWithCaller || ''), /symbols:/);
            const fullHintNoCaller = buildMidLoopHint(repo, join(repo, 'plexer'), 'src/orphan.js', { seenSpans: { 'src/orphan.js': [[1, 3]] } });
            assert.equal(fullHintNoCaller, null, 'fully seen file with 0 callers must skip mid-loop hint');

            // 3. Gemini CLI Turn-0 gate: clean 0B on meta and unmatched prompts (no unconditional orientation), emits context on matched prompt
            const gemMeta = JSON.parse(await handleTurn0Hook('gemini', {
                session_id: sidGem, cwd: repo, prompt: 'thanks',
            }, { captureStdout: true }));
            assert.equal(gemMeta.hookSpecificOutput, undefined, 'meta prompt must not emit context');

            const gemUnmatched = JSON.parse(await handleTurn0Hook('gemini', {
                session_id: sidGem, cwd: repo, prompt: 'How is billing configured in this repository?',
            }, { captureStdout: true }));
            assert.equal(gemUnmatched.hookSpecificOutput, undefined, 'unmatched Gemini Turn-0 must emit clean 0B instead of unconditional orientation');

            const gemMatched = JSON.parse(await handleTurn0Hook('gemini', {
                session_id: sidGem, cwd: repo, prompt: 'How does `leafOp` work in src/leaf.js?',
            }, { captureStdout: true }));
            assert.match(String(gemMatched.hookSpecificOutput?.additionalContext || ''), /leafOp/);

            const gemSecond = JSON.parse(await handleTurn0Hook('gemini', {
                session_id: sidGem, cwd: repo, prompt: 'What about database migrations in this repository?',
            }, { captureStdout: true }));
            assert.equal(gemSecond.hookSpecificOutput, undefined, 'subsequent unmatched turn must remain silent');

            // 4. antigravity-cli recognized in setup.js & antigravity.js
            mkdirSync(join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
            const targets = globalSetupTargets({ home: fakeHome, bin: false, skills: false, hooks: true, mcp: false });
            assert.ok(targets.some((t) => t.id === 'antigravity-plugin'), 'setup must recognize ~/.gemini/antigravity-cli');
            installAntigravitySkill(fakeHome, { pkgRoot: REPO_ROOT, skills: false, hooks: true });
            assert.equal(existsSync(join(fakeHome, '.gemini', 'config')), true);
            runGlobalSetup({ home: fakeHome, bin: false, skills: false, hooks: true, mcp: false, pkgRoot: REPO_ROOT });
            assert.equal(existsSync(join(fakeHome, '.gemini', 'config', 'plugins', 'plexer')), true);

            // 5. Claude statusline includes cache_read_input_tokens + cache_creation_input_tokens
            const statusOut = execFileSync(process.execPath, ['-e', `import { main } from ${JSON.stringify(join(REPO_ROOT, 'src', 'claude', 'statusline.js'))}; main();`], {
                input: JSON.stringify({
                    cwd: repo,
                    context_window: {
                        used_percentage: 75,
                        current_usage: { input_tokens: 1000, cache_read_input_tokens: 145000, cache_creation_input_tokens: 5000 },
                    },
                }),
                encoding: 'utf8',
            });
            assert.match(statusOut, /151K|compact/i, `statusline must count cached input tokens, got: ${statusOut}`);

            // 6. corpusVocabCache clears via registerGraphCacheClearer
            const v1 = buildCorpusVocab(join(repo, 'plexer'));
            assert.ok(v1 !== null);
            invalidateGraphCaches(join(repo, 'plexer'));
            const v2 = buildCorpusVocab(join(repo, 'plexer'));
            assert.ok(v2 !== null && v2 !== v1, 'invalidateGraphCaches must clear corpusVocabCache');

            // 7. MCP --code-mode instructions are compact and list plexer_batch + plexer_edit
            const cmInstr = mcpInstructions({ codeMode: true });
            assert.equal(cmInstr, codeModeMcpInstructions());
            assert.match(cmInstr, /plexer_batch/);
            assert.match(cmInstr, /plexer_edit/);
            assert.doesNotMatch(cmInstr, /plexer_find_code/);
            assert.ok(cmInstr.length < 500);

            // Verify MCP server initialize emits code-mode instructions when started with --code-mode
            const mcpProc = spawn(process.execPath, [join(REPO_ROOT, 'bin', 'plexer.js'), 'mcp', '--code-mode'], {
                cwd: repo,
                env: { ...process.env, PLEXER_NO_DAEMON: '1' },
                stdio: ['pipe', 'pipe', 'ignore'],
            });
            const initReply = await new Promise((resolveDone, rejectDone) => {
                let buf = '';
                const timer = setTimeout(() => { mcpProc.kill(); rejectDone(new Error('mcp timeout')); }, 5000);
                mcpProc.stdout.on('data', (d) => {
                    buf += d.toString('utf8');
                    const nl = buf.indexOf('\n');
                    if (nl !== -1) {
                        clearTimeout(timer);
                        resolveDone(JSON.parse(buf.slice(0, nl)));
                        mcpProc.stdin.end();
                    }
                });
                mcpProc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } })}\n`);
            });
            assert.match(String(initReply?.result?.instructions || ''), /plexer_batch/);
            assert.doesNotMatch(String(initReply?.result?.instructions || ''), /plexer_find_code/);

            // 8. Shared fence-safe truncation + cleanups
            const fenced = 'header\n```js\n' + Array.from({ length: 40 }, (_, i) => `const x${i} = ${i};`).join('\n') + '\n```';
            const trunc = truncateFenceSafeBytes(fenced, 200, { footer: '...cut' });
            assert.equal((trunc.match(/^```/gm) || []).length % 2, 0, 'truncated markdown must keep fences balanced');
            assert.equal((closeUnclosedFence('a\n```js\ncode').match(/^```/gm) || []).length % 2, 0);
            assert.equal((fitAgyEphemeral(fenced, 200).match(/^```/gm) || []).length % 2, 0);

            assert.equal(hooksShim('/tmp/baked').includes('globalGeminiHelpers'), false, 'stale globalGeminiHelpers removed from hooksShim');
            assert.equal('NUDGE_CAP' in claudeFormat, false, 'dead NUDGE_CAP removed from format.js');

            // handleAgyPostEdit still works via handleAgyPostTool delegation
            const editOut = handleAgyPostEdit({
                conversationId: sidAgy,
                workspacePaths: [repo],
                toolCall: { name: 'edit_file', args: { Path: join(repo, 'src', 'leaf.js') } },
            }, { captureStdout: true });
            assert.equal(editOut, '{}\n');
            assert.ok(readAgySession(sidAgy).workingSet?.editedFiles?.includes('src/leaf.js'));
        } finally {
            rmSync(agySessionPath(sidAgy), { force: true });
            rmSync(agySessionPath(sidGem), { force: true });
            rmSync(repo, { recursive: true, force: true });
            rmSync(fakeHome, { recursive: true, force: true });
        }
    });
});
