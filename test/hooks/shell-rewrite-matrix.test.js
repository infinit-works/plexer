import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { decodeBatchPayload } from '../../src/cli/batch.js';
import { rewriteChainedExplorationToBatch, rewriteShellExplorationCommand } from '../../src/hooks/agy/shell-rewrite.js';
import { handleAgyPostTool } from '../../src/hooks/engine/post-tool.js';
import { evaluateAgyPreTool } from '../../src/hooks/engine/pre-tool.js';
import { handleAgyPreInvocation } from '../../src/hooks/engine/turn0.js';
import { emptyAgySession } from '../../src/hooks/session.js';
import { makeRepo } from '../helpers/hook-repo.js';

const { root } = await makeRepo({ after }, {
    'package.json': '{ "name": "shell-rewrite", "type": "module", "scripts": { "test": "node --test" } }\n',
    'README.md': '# Fixture\nThis doc mentions validateToken and comit typo.\n',
    'config/defaults.json': '{ "retryCap": 3, "timeoutMs": 5000 }\n',
    'src/core/auth.js': `export const AUTH_CFG = { issuer: 'local', strict: true };
export function validateToken(raw) {
    if (!raw || typeof raw !== 'string') return false;
    const parts = raw.split('.');
    return parts.length === 3;
}
export function validateTokenStrict(raw) {
    return validateToken(raw) && raw.startsWith('v2.');
}
export function registerCodec(name, fn) {
    const key = String(name);
    const wrapped = (x) => fn(x);
    const meta = { key, active: true };
    return { wrapped, meta };
}
// trailing line 1
// trailing line 2
// trailing line 3
// trailing line 4
// trailing line 5
`,
    'src/core/session.js': `import { validateToken, registerCodec } from './auth.js';
export function checkSession(tok) {
    if (!validateToken(tok)) return null;
    return { ok: true, tok };
}
export function reset() {
    return registerCodec('session', (v) => v);
}
`,
    'src/api/handler.js': `import { checkSession, reset } from '../core/session.js';
import { validateToken } from '../core/auth.js';
export function handleRequest(req) {
    const ok = checkSession(req.token) && validateToken(req.token);
    return ok ? { status: 200 } : { status: 401 };
}
export function handleReset() {
    return reset();
}
`,
    'src/api/metrics.js': `import { handleRequest } from './handler.js';
export function collectMetrics(req) {
    return { code: handleRequest(req).status };
}
`,
    'src/api/router.js': `import { handleRequest } from './handler.js';
import { collectMetrics } from './metrics.js';
export function dispatchRoute(req) {
    return { res: handleRequest(req), m: collectMetrics(req) };
}
`,
    'src/api/boot.js': `import { dispatchRoute } from './router.js';
export function bootServer(req) {
    return dispatchRoute(req);
}
`,
    'packages/ui/src/Clock.luau': `--!strict
local Clock = {}
function Clock.connect(cb: () -> ())
    return function()
        cb()
    end
end
return Clock
`,
    'tests/auth.js': `import { validateToken } from '../src/core/auth.js';
export function runAuthTests() {
    return validateToken('a.b.c');
}
`,
});

const rewrite = (command) => rewriteShellExplorationCommand(command, { repoRoot: root }) ?? rewriteChainedExplorationToBatch(command, { repoRoot: root });
const plexerArgs = (command) => command?.replace(/^.*?\bplexer(?:\.js)?['"]? /, '');

describe('a shell search becomes the matching plexer command', () => {
    for (const [command, expected] of [
        ['grep -rn "validateToken" src/ | head -n 20', 'grep validateToken --max-lines 20 --in src'],
        ['grep -rn "validateToken" src/ 2>/dev/null', 'grep validateToken --in src'],
        ['grep -rn "validateToken" src/ || true', 'grep validateToken --in src'],
        ["grep -n 'AUTH_CFG\\.issuer' src/core/auth.js", "grep 'AUTH_CFG\\.issuer' --in src/core/auth.js"],
        ['grep -rn "validateToken\\|registerCodec" src/', "grep 'validateToken|registerCodec' --in src"],
        ['git grep -n "validateToken" src/ tests/ | head -n 30', 'grep validateToken --max-lines 30 --in src --in tests'],
        ['grep -rn "reset()" src/', "grep 'reset\\(\\)' --in src"],
        ['grep -rn "registerCodec(" src/', "grep 'registerCodec\\(' --in src"],
        ['grep -rn "\\<validateToken\\>" src/', "grep '(?<![A-Za-z0-9_])(?=[A-Za-z0-9_])validateToken(?<=[A-Za-z0-9_])(?![A-Za-z0-9_])' --in src"],
        ['grep -n -B 3 "handleRequest" src/api/handler.js', 'grep handleRequest -B 3 --in src/api/handler.js'],
        ['grep -n -A10 "Clock\\.connect" packages/ui/src/Clock.luau', "grep 'Clock\\.connect' -A 10 --in packages/ui/src/Clock.luau"],
        ['grep -rnw "validateToken" src/', 'grep validateToken -w --in src'],
        ['grep -rl "validateToken" src/', 'grep validateToken -l --in src'],
        ['grep -rc "validateToken" src/', 'grep validateToken -c --in src'],
        ['rg -m 2 "validateToken" src/', 'grep validateToken -m 2 --in src'],
        ['grep -rnE "validateToken|reset" src/ --exclude-dir=.git --exclude-dir=node_modules', "grep 'validateToken|reset' --in src"],
        ['grep -rn --include="*.luau" "Clock" packages/', 'grep Clock --in packages --ext .luau'],
        ['rg -g "*.js" "validateToken" .', 'grep validateToken --ext .js'],
        ['cd src && grep -rn "validateToken" core/ | head -n 10', 'grep validateToken --max-lines 10 --in src/core'],
        ['echo "---" && grep -rn "validateToken" src/ | head -n 15', 'grep validateToken --max-lines 15 --in src'],
        ['cat src/core/auth.js | head -n 10', 'read src/core/auth.js:L1-L10'],
        ['cat src/core/auth.js | tail -n 5', 'read src/core/auth.js:L16-L20'],
    ]) {
        it(command, () => assert.equal(plexerArgs(rewrite(command)), expected));
    }
});

describe('chained searches become one batch with the same steps', () => {
    for (const [command, steps] of [
        [`grep -n "registerCodec" src/core/auth.js && awk 'NR>=2 && NR<=6 {print NR": "$0}' src/core/session.js`,
            [['grep', 'registerCodec', '--in', 'src/core/auth.js'], ['read', 'src/core/session.js:L2-L6']]],
        ['plexer read src/core/auth.js:L1-L6 && grep -n "handleRequest" src/api/handler.js',
            [['read', 'src/core/auth.js:L1-L6'], ['grep', 'handleRequest', '--in', 'src/api/handler.js']]],
    ]) {
        it(command, () => {
            const [name, payload] = plexerArgs(rewrite(command)).split(' ');
            assert.equal(name, '_batch');
            assert.deepEqual(decodeBatchPayload([payload]), steps);
        });
    }
});

describe('a command plexer cannot reproduce exactly stays as it is', () => {
    for (const [reason, command] of [
        ['searches an unindexed config file', 'grep -n "retryCap" config/defaults.json'],
        ['filters another command', 'ps -ef | grep node'],
        ['filters its matches', 'grep -rn "validateToken" src/ | grep -v test'],
        ['prints only the match', 'grep -no "validate[A-Za-z]*" src/core/auth.js'],
        ['uses Perl syntax', 'grep -nP "(?<=function )\\w+" src/core/auth.js'],
        ['lists files without a match', 'grep -rL "validateToken" src/'],
        ['uses a POSIX character class', 'grep -n "[[:alpha:]]" src/core/auth.js'],
        ['excludes an indexed directory by path', 'grep -rn --exclude-dir=src/api "validateToken" src/'],
        ['keeps only the last matches', 'grep -rn "validateToken" src/ | tail -n 5'],
        ['counts its matches', 'grep -rn "validateToken" src/ | wc -l'],
        ['writes to a file', 'grep -rn "validateToken" src/ > /tmp/out.txt'],
        ['searches outside the repository', 'grep -rn "root" /etc/hosts'],
        ['prints fields with awk', "awk '{print $1}' src/core/auth.js"],
        ['follows a command that is not a search', 'ls src/ && grep -rn "validateToken" src/'],
    ]) {
        it(`${reason}: ${command}`, () => assert.equal(rewrite(command), null));
    }
});

describe('running the rewritten command finds what the shell command finds', () => {
    const run = (command) => execFileSync('sh', ['-c', rewrite(command)], { cwd: root, encoding: 'utf8' });

    for (const [name, command, present, absent = []] of [
        ['files with a whole-word match', 'grep -rwl "validateToken" src', ['src/core/auth.js', 'src/core/session.js', 'src/api/handler.js'], ['validateTokenStrict', 'router.js']],
        ['match counts per file', 'grep -rc "validateToken" src/core', ['src/core/auth.js: 3', 'src/core/session.js: 2']],
        ['whole-word counts per file', 'grep -rwc "validateToken" src/core', ['src/core/auth.js: 2', 'src/core/session.js: 2']],
        ['lines after a match', 'grep -n -A 8 "function registerCodec" src/core/auth.js', ['10: export function registerCodec', '18: // trailing line 3'], ['trailing line 4']],
        ['one file type', 'grep -rn --include="*.luau" "Clock" .', ['packages/ui/src/Clock.luau', 'searched 1 indexed files']],
        ['both halves of a chain', 'grep -n "validateToken" src/core/auth.js && grep -n "handleRequest" src/api/handler.js', ['export function validateToken(raw)', 'export function handleRequest(req)']],
    ]) {
        it(name, () => {
            const output = run(command);
            assert.deepEqual({ missing: present.filter((part) => !output.includes(part)), unwanted: absent.filter((part) => output.includes(part)) }, { missing: [], unwanted: [] }, output);
        });
    }

    it('a head limit bounds the printed lines', () => {
        assert.ok(run('grep -rn "validateToken" . | head -n 3').match(/^ *\d+: /gm).length <= 3);
    });
});

it('the tool hook hands the rewritten command to the host', () => {
    const { overwrite } = evaluateAgyPreTool(
        { toolCall: { name: 'run_command', args: { CommandLine: 'grep -rn "validateToken" src/ 2>/dev/null | head -n 30' } } },
        { repoRoot: root, agyState: emptyAgySession() },
    );
    assert.equal(plexerArgs(overwrite.CommandLine), 'grep validateToken --max-lines 30 --in src');
});

const REVIEW = 'Perform a read-only architectural review across `src/core/auth.js`, `src/core/session.js`, `src/api/handler.js`, and `src/api/router.js`.';
const session = (conversationId, sessionStore = new Map()) => {
    const event = { conversationId, cwd: root, workspacePaths: [root] };
    const opts = { captureStdout: true, sessionStore };
    return {
        prompt: async (prompt) => JSON.parse(await handleAgyPreInvocation({ ...event, prompt }, opts)).injectSteps?.map((step) => step.systemMessage?.systemMessage).join('\n') ?? '',
        read: (file) => handleAgyPostTool({ ...event, toolCall: { name: 'read_file', args: { Path: join(root, file), StartLine: 1, EndLine: 3 } } }, opts),
    };
};

describe('prompts that need no code context get none', () => {
    for (const [name, prompt] of [
        ['a config change', 'Update `config/defaults.json` to change `retryCap` from 3 to 5.'],
        ['a README typo', 'Fix the typo `comit` -> `commit` in `README.md`. Do not modify any code files.'],
        ['a review that names its files', REVIEW],
        ['a question that forbids reading files', 'Without reading or modifying repository files, explain why token expiry matters.'],
    ]) {
        it(name, async () => assert.doesNotMatch(await session(name).prompt(prompt), /\[plexer\]/));
    }
});

describe('an open-ended prompt gets a repo map of at most 450 bytes', () => {
    for (const prompt of [
        '/plan Let us redesign how errors and observability work across this entire backend architecture.',
        '/grill-me Help me rethink the overall developer experience and performance pipeline here.',
    ]) {
        it(prompt, async () => {
            const message = await session(prompt).prompt(prompt);
            assert.match(message, /\[plexer\] repo map/);
            assert.ok(Buffer.byteLength(message) <= 450, message);
        });
    }
});

it('hints after file reads stop at five per session when enabled', async (t) => {
    process.env.PLEXER_MID_LOOP = '1';
    t.after(() => delete process.env.PLEXER_MID_LOOP);
    const { read, prompt } = session('hints');
    const hinted = [];
    for (const file of ['core/auth', 'core/session', 'api/handler', 'api/metrics', 'api/router', 'api/boot'].map((name) => `src/${name}.js`)) {
        read(file);
        if ((await prompt(REVIEW)).includes('[plexer] graph context for ')) hinted.push(file);
    }
    assert.equal(hinted.length, 5, hinted.join(', '));
});
