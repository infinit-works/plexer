import '../helpers/surface-helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { buildGraph } from '../../src/graph/build.js';
import { evaluateAgyPreTool } from '../../src/hooks/engine/pre-tool.js';
import { handleCodexTurn0 } from '../../src/hooks/adapters/codex.js';
import { TERSE_DIRECTIVE } from '../../src/hooks/prompt/terse.js';
import { formatLeanTurn0 } from '../../src/hooks/format.js';

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'plexer-host-dispatch-'));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    return root;
}

if (process.platform !== 'win32') test('Antigravity resolves the CLI inside the tool shell and never retries failed commands', t => {
    const root = fixture(t);
    const bin = join(root, 'tool bin');
    mkdirSync(bin);
    const fake = (name, text) => writeFileSync(join(bin, name), '#!/bin/sh\n' + text, { mode: 0o755 });
    fake('npm', 'echo original >> events; exit 7');
    const prior = process.env.PATH;
    process.env.PATH = bin + delimiter + prior;
    t.after(() => { process.env.PATH = prior; });
    const evaluate = CommandLine => evaluateAgyPreTool({ toolCall: { name: 'run_command', args: { CommandLine } } },
        { hostKind: 'agy', repoRoot: root, sessionId: 'dispatch', agyState: { editedInPrompt: true } });
    const run = (command, shell = '/bin/sh') => {
        const result = spawnSync(shell, ['-ec', command], { env: { PATH: bin, PLEXER_NO_DAEMON: '1' }, encoding: 'utf8', cwd: root });
        assert.ifError(result.error);
        return result;
    };
    fake('plexer', 'echo wrapped >> events; exit 127');
    const res = evaluate('npm test');
    assert.equal(res.additionalContext, undefined);
    assert.equal(evaluate("npm test <<'INPUT'\nexample").overwrite, undefined);
    assert.equal(evaluate('npm test \\').overwrite, undefined);
    const cmd = res.overwrite.CommandLine;
    assert.match(cmd, /exec --b64/);
    assert.equal(run(cmd).status, 7, 'missing Node interpreter');
    fake('node', 'exit 0');
    assert.equal(run(cmd).status, 127, 'the wrapper already ran');
    // When plexer is resolvable on PATH, existing plexer commands avoid unnecessary PATH-probe rewrites
    assert.equal(evaluate("printf 'first' && plexer read needle.js:L1-L1").overwrite, undefined);
    assert.equal(evaluate('false && plexer grep needle').overwrite, undefined);
    assert.equal(evaluate("echo '&& plexer grep needle'").overwrite, undefined);
    const chainedOnPath = evaluate('plexer read needle.js:L1-L1 && plexer callers needle').overwrite.CommandLine;
    assert.match(chainedOnPath, /^plexer _batch /);
    assert.doesNotMatch(chainedOnPath, /command -v plexer/);
    const envSessionRes = evaluateAgyPreTool(
        { conversationId: 'dispatch', toolCall: { name: 'run_command', args: { CommandLine: 'plexer read needle.js:L1-L1' } } },
        { hostKind: 'agy', repoRoot: root, sessionId: 'dispatch', envFlags: { antigravityConversationId: 'dispatch' } },
    );
    assert.equal(envSessionRes.overwrite, undefined, 'on-PATH plexer command with propagated session needs no CommandLine overwrite');
    const bash = existsSync('/bin/bash');
    if (bash) {
        chmodSync(join(bin, 'plexer'), 0o644);
        assert.equal(run(cmd, '/bin/bash').status, 7, 'Bash may resolve a non-executable file');
    }
    rmSync(join(bin, 'plexer'));
    rmSync(join(bin, 'node'));
    // When plexer is NOT on PATH, fallback subshell guarding stays active
    process.env.PATH = bin;
    writeFileSync(join(root, 'needle.js'), 'export function needle() {}');
    const mixed = evaluate("printf 'first' && plexer read needle.js:L1-L1").overwrite.CommandLine;
    assert.match(mixed, /&& \(if /);
    assert.equal(run(evaluate('false && plexer grep needle').overwrite.CommandLine).status, 1);
    const result = run(mixed);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^first[\s\S]*function needle/, result.stderr);
    const inaccessible = mixed.replaceAll('plexer.js', 'hidden-plexer.js');
    const unavailable = run(inaccessible);
    assert.equal(unavailable.status, 127);
    assert.match(unavailable.stderr, /CLI unavailable/);
    assert.doesNotMatch(unavailable.stderr, /command not found/);
    const redirect = evaluate('plexer read needle.js:L1-L1 2>&1 || true; printf done').overwrite.CommandLine;
    assert.match(run(redirect).stdout, /function needle[\s\S]*done$/);
    fake('node', 'echo shell-node; exit 0');
    const alternate = mixed.replaceAll(process.execPath, '/missing/node');
    assert.equal(run(alternate).stdout, 'firstshell-node\n');
    assert.equal(run(cmd).status, 7, 'tool shell lacks the hook PATH');
    assert.equal(readFileSync(join(root, 'events'), 'utf8'), 'original\nwrapped\n' + 'original\n'.repeat(bash ? 2 : 1));
});

test('lean pointers omit an echoed title but retain meaningful signatures', () => {
    const render = snippet => formatLeanTurn0({ hits: [{ title: 'scale · constant', pointer: 'src/tax.js:L2-L2', snippet }] });
    assert.doesNotMatch(render('scale'), / — scale/);
    assert.match(render('scale = 100'), /scale = 100/);
});

test('Codex keeps shared guidance stable across fresh sessions while preserving source and opt-out', async t => {
    const root = fixture(t);
    mkdirSync(join(root, 'src'));
    const file = join(root, 'src', 'amount.js');
    writeFileSync(file, 'export function computeInvoiceAmount(n) { return n + 11; }\n');
    await buildGraph(root);
    const locate = async prompt => {
        const raw = await handleCodexTurn0({ cwd: root, session_id: crypto.randomUUID(), prompt },
            { captureStdout: true, envFlags: { terse: true } });
        return JSON.parse(raw).hookSpecificOutput?.additionalContext || '';
    };
    const location = await locate('Which file defines computeInvoiceAmount()?');
    assert.match(location, /src\/amount\.js:L1/);
    assert.doesNotMatch(location, /return n|plexer terse/);
    const detail = await locate('Which file defines computeInvoiceAmount and what does it return?');
    assert.match(detail, /return n \+ 11/);
    const ask = async (terse = true) => {
        const raw = await handleCodexTurn0({ cwd: root, session_id: crypto.randomUUID(),
            prompt: 'In src/amount.js, update computeInvoiceAmount to accept a discount and preserve the default behavior.' },
        { captureStdout: true, envFlags: { terse } });
        return JSON.parse(raw).hookSpecificOutput.additionalContext;
    };
    const a = await ask();
    assert.ok(a.startsWith(TERSE_DIRECTIVE), a);
    assert.match(a, /return n \+ 11/);
    assert.equal(await ask(), a);
    writeFileSync(file, 'export function computeInvoiceAmount(n) { return n + 123; }\n');
    const b = await ask();
    assert.ok(b.startsWith(TERSE_DIRECTIVE));
    assert.match(b, /return n \+ 123/);
    assert.doesNotMatch(b, /return n \+ 11/);
    assert.ok(!(await ask(false)).includes(TERSE_DIRECTIVE));
});
