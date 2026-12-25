import '../helpers/surface-helpers.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildGraph } from '../../src/graph/build.js';
import { loadMiddlewareConfig, setMiddlewareConfigValue } from '../../src/config/middleware.js';
import {
    COMPACT_HOOK_BUDGETS,
    HIGH_HOOK_BUDGETS,
    HIGH_NARROW_HOOK_BUDGETS,
    HOOK_BUDGETS,
    resolveHookBudgets,
} from '../../src/hooks/prompt/budget.js';
import { recordWorkingSetCheck, recordWorkingSetEdit } from '../../src/hooks/agy/working-set.js';
import { recordEmittedRetrievalTextSpans } from '../../src/util/spans.js';
import { computeReadPreToolWidening, evaluateAgyPreTool } from '../../src/hooks/engine/pre-tool.js';
import { evaluateSearchAndGatePreTool } from '../../src/hooks/agy/shell-rewrite.js';
import { formatRetrieval } from '../../src/hooks/format.js';
import { mergePlexerHooks } from '../../src/claude/settings-merge.js';
import { installCodexHooks, installGeminiHooks } from '../../src/hosts/codex-hooks.js';
import { antigravityPluginRules } from '../../src/hosts/instructions.js';
import { BIN_LAUNCH, mcpTargets } from '../../src/hosts/mcp-config.js';
import {
    cleanPromptBoilerplate,
    classifyTurn0EmissionMode,
    hasNegativeRepoAccessConstraint,
    isSyntheticOrMetaPrompt,
} from '../../src/hooks/prompt/intent.js';
import { queryPromptContext } from '../../src/hooks/prompt/pin.js';
import { TERSE_DIRECTIVE, shouldEmitTerseDirective } from '../../src/hooks/prompt/terse.js';
import { dispatchHostEvent, handleHostPreTool } from '../../src/hooks/dispatch.js';
import { handleAgyPreInvocation, handleTurn0Hook } from '../../src/hooks/engine/turn0.js';
import { classifyExecFilterKind, shouldAutoCompressCommand } from '../../src/exec/compress.js';
import { filterTestOutput } from '../../src/exec/filters/tests.js';
import { startDaemon } from '../../src/daemon/plexerd.js';
import { sendDaemonRpc } from '../../src/util/socket-path.js';
import { agySessionPath, emptyAgySession } from '../../src/hooks/session.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_PLEXER = join(REPO_ROOT, 'bin', 'plexer.js');
const HOOK_RUNNER = join(REPO_ROOT, 'bin', 'plexer-hook-run.sh');
const HOOK_CLIENT = join(REPO_ROOT, 'bin', 'plexer-hook-client.cjs');

describe('Workstream 3: Empirical API Cost & Wall-Time Reduction + Heuristic Cleanup', () => {
    it('has no benchmark-shaped heuristics in prompt handling and bin/plexer.js', async () => {
        // Benchmark evaluation phrases are no longer suppressed by META_EVALUATION_RE
        assert.equal(isSyntheticOrMetaPrompt('Why is retrieval performing worse on wall-time saved and token usage?'), false);

        // Legacy SWE-bench wrappers are no longer special-cased, while generic path normalization remains
        const cleaned = cleanPromptBoilerplate('Working directory: /tmp/work\nInspect /app/src/parser.js and `/tmp/work/src/lexer.js`');
        assert.ok(cleaned.includes('src/parser.js'));
        assert.ok(!cleaned.includes('Working directory:'));
        const sweWrapped = cleanPromptBoilerplate('A code repository is available in /repo\n<pr_description>\nFix bug\n</pr_description>');
        assert.ok(sweWrapped.includes('<pr_description>'), 'legacy SWE-bench pr_description tag should not be stripped');

        // A prompt with arbitrary markdown headings finds the function of every section
        const repo = mkdtempSync(join(tmpdir(), 'plexer-headings-'));
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(join(repo, 'src', 'auth.js'), 'export function validateSessionToken(tok) { return Boolean(tok); }\n');
            writeFileSync(join(repo, 'src', 'rate.js'), 'export function checkRateBucket(ip) { return ip.length > 0; }\n');
            const mdPrompt = [
                '## Authentication Flow',
                '- Update `validateSessionToken` in `src/auth.js` to reject expired signatures and emit audit events.',
                '## Throttling Policy',
                '- Enforce `checkRateBucket` in `src/rate.js` before forwarding requests to upstream handlers.',
            ].join('\n');
            await buildGraph(repo, { force: true });
            const titles = queryPromptContext(repo, mdPrompt, {}).hits.map((h) => h.title.split(' · ')[0]);
            assert.ok(titles.includes('validateSessionToken') && titles.includes('checkRateBucket'), titles.join(', '));
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }

        // bin/plexer.js honors explicit PLEXER_DISABLED=1 and does NOT sniff /tmp/plexer-ab-*-cold
        const coldDir = mkdtempSync(join(tmpdir(), 'plexer-ab-test-'));
        const coldSub = join(coldDir, 'run-cold');
        mkdirSync(coldSub, { recursive: true });
        try {
            const normalRun = spawnSync(process.execPath, [BIN_PLEXER, '--version'], {
                cwd: coldSub,
                encoding: 'utf8',
                env: { ...process.env, PLEXER_NO_DAEMON: '1', PLEXER_DISABLED: '' },
            });
            assert.equal(normalRun.status, 0, `bin/plexer.js should not sniff -cold path: ${normalRun.stderr}`);

            const disabledRun = spawnSync(process.execPath, [BIN_PLEXER, '--version'], {
                cwd: REPO_ROOT,
                encoding: 'utf8',
                env: { ...process.env, PLEXER_NO_DAEMON: '1', PLEXER_DISABLED: '1' },
            });
            assert.equal(disabledRun.status, 127, 'PLEXER_DISABLED=1 must exit 127');
        } finally {
            rmSync(coldDir, { recursive: true, force: true });
        }
    });

    it('wires PreCompress/PreCompact hooks to snapshot working-set anchor cleanly', async () => {
        const agyState = emptyAgySession();
        recordWorkingSetEdit(agyState, 'src/router.js', 'dispatchRoute');
        recordWorkingSetCheck(agyState, 'npm test', 0);

        // hooks.json omits unsupported AGY PreCompress (PreInvocation detectCompactionReset handles compaction)
        // while Claude settings-merge includes PreCompact
        const hooksJson = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks.json'), 'utf8'));
        assert.equal(hooksJson.plexer.PreCompress, undefined, 'hooks.json must not register unsupported PreCompress');
        const claudeHooks = mergePlexerHooks({}).merged.hooks;
        assert.ok(Array.isArray(claudeHooks.PreCompact), 'Claude settings-merge must register PreCompact');
        assert.match(claudeHooks.PreCompact[0].hooks[0].command, /pre-compact/);

        // Dispatcher agy-pre-compress & pre-compact cleanly snapshot working-set anchor
        const store = new Map();
        const preState = emptyAgySession();
        preState.editTargetFiles = ['src/router.js'];
        recordWorkingSetEdit(preState, 'src/router.js', 'dispatchRoute');
        store.set('pre-compact-sid', preState);
        const resAgy = await dispatchHostEvent('agy-pre-compress', { conversationId: 'pre-compact-sid' }, { captureStdout: true, sessionStore: store });
        assert.equal(resAgy.trim(), '{}');
        assert.equal(preState.postCompactWorkingSetReady, true);
        assert.deepEqual(preState.postCompactAnchorFiles, ['src/router.js']);

        const store2 = new Map();
        const claudeState = emptyAgySession();
        claudeState.lastEditedFile = 'src/auth.js';
        store2.set('claude-pre-sid', claudeState);
        const resClaude = await dispatchHostEvent('pre-compact', { session_id: 'claude-pre-sid' }, { captureStdout: true, sessionStore: store2 });
        assert.equal(resClaude.trim(), '{}');
        assert.equal(claudeState.postCompactWorkingSetReady, true);
        assert.deepEqual(claudeState.postCompactAnchorFiles, ['src/auth.js']);
    });

    it('defaults terse:true with smart scoping (emits on matched Turn-0, suppressed on NC1/NC2/NC4) and drops Gemini/Cursor unmatched orientation fallback', async () => {
        const tmp = mkdtempSync(join(tmpdir(), 'plexer-terse-w3-'));
        const repo = join(tmp, 'repo');
        const cfgFile = join(tmp, 'global-config.json');
        mkdirSync(join(repo, 'src'), { recursive: true });
        try {
            writeFileSync(join(repo, 'src', 'billing.js'), [
                'export function computeInvoiceTotal(items, taxRate) {',
                '  let sum = 0;',
                '  for (const it of items) sum += it.price * it.qty;',
                '  return Math.round(sum * (1 + taxRate) * 100) / 100;',
                '}',
            ].join('\n'));
            writeFileSync(join(repo, 'README.md'), '# Demo repo\nHelo world\n');
            await buildGraph(repo, { force: true });

            // Default config has terse: true, opt-out via PLEXER_NO_TERSE=1 and config set terse false
            const defCfg = loadMiddlewareConfig(repo, { globalPath: cfgFile, env: {} });
            assert.equal(defCfg.terse, true);
            const envOff = loadMiddlewareConfig(repo, { globalPath: cfgFile, env: { PLEXER_NO_TERSE: '1' } });
            assert.equal(envOff.terse, false);
            setMiddlewareConfigValue('terse', 'false', { global: true, globalPath: cfgFile });
            const fileOff = loadMiddlewareConfig(repo, { globalPath: cfgFile, env: {} });
            assert.equal(fileOff.terse, false);

            // NC4 negative repo-access constraint detection
            const nc4Prompt = 'Explain how TLS handshakes work without reading any repository files.';
            assert.equal(hasNegativeRepoAccessConstraint(nc4Prompt), true);
            assert.equal(isSyntheticOrMetaPrompt(nc4Prompt), true);
            assert.equal(classifyTurn0EmissionMode(nc4Prompt, { hits: [{ pointer: 'src/billing.js:L1-L5' }] }, { hasPinned: true }), 'suppress');

            // NC1 trivial doc edit -> 0B (no Turn-0 and no terse directive)
            const nc1Store = new Map();
            const nc1Out = await handleAgyPreInvocation({
                conversationId: 'nc1-sid',
                workspacePaths: [repo],
                prompt: 'Fix typo in README.md',
            }, { captureStdout: true, sessionStore: nc1Store });
            assert.equal(nc1Out.trim(), '{}', 'NC1 trivial doc edit must emit 0B');

            // NC2 conceptual 0-tool prompt -> 0B (no Turn-0 and no terse directive)
            const nc2Store = new Map();
            const nc2Out = await handleAgyPreInvocation({
                conversationId: 'nc2-sid',
                workspacePaths: [repo],
                prompt: 'What is the difference between TCP and UDP?',
            }, { captureStdout: true, sessionStore: nc2Store });
            assert.equal(nc2Out.trim(), '{}', 'NC2 conceptual prompt must emit 0B');

            // NC4 negative repo-access prompt -> 0B across AGY and Gemini/Cursor
            const nc4Store = new Map();
            const nc4Agy = await handleAgyPreInvocation({
                conversationId: 'nc4-agy',
                workspacePaths: [repo],
                prompt: 'Summarize async generators without inspecting repo files.',
            }, { captureStdout: true, sessionStore: nc4Store });
            assert.equal(nc4Agy.trim(), '{}', 'NC4 prompt must emit 0B on AGY');

            // Gemini & Cursor unmatched Turn-0 emit 0B (no unconditional readOrientation fallback)
            const gemStore = new Map();
            const gemNc2 = await handleTurn0Hook('gemini', {
                session_id: 'gem-nc2',
                cwd: repo,
                prompt: 'What is the difference between mutex and semaphore?',
            }, { captureStdout: true, sessionStore: gemStore });
            assert.equal(gemNc2.trim(), '{}', 'Gemini unmatched Turn-0 must not inject readOrientation fallback');

            const curStore = new Map();
            const curNc2 = await handleTurn0Hook('cursor', {
                session_id: 'cur-nc2',
                cwd: repo,
                prompt: 'What is the difference between mutex and semaphore?',
            }, { captureStdout: true, sessionStore: curStore });
            assert.deepEqual(JSON.parse(curNc2), { continue: true }, 'Cursor unmatched Turn-0 must not inject readOrientation fallback');

            // Matched Turn-0 emits BOTH retrieval context AND TERSE_DIRECTIVE (hermetic empty global config)
            const matchStore = new Map();
            const emptyGlobalCfg = join(tmp, 'empty-global-config.json');
            const matchOut = JSON.parse(await handleAgyPreInvocation({
                conversationId: 'match-sid',
                workspacePaths: [repo],
                prompt: 'Explain how `computeInvoiceTotal` rounds totals in `src/billing.js`',
            }, { captureStdout: true, sessionStore: matchStore, globalConfigPath: emptyGlobalCfg }));
            const sysMsg = matchOut.injectSteps?.[0]?.systemMessage?.systemMessage || '';
            assert.ok(sysMsg.includes('computeInvoiceTotal'), 'Matched Turn-0 must inject symbol context');
            assert.ok(sysMsg.includes(TERSE_DIRECTIVE), 'Matched Turn-0 must emit TERSE_DIRECTIVE by default');
            assert.ok(sysMsg.startsWith(TERSE_DIRECTIVE), 'Static guidance precedes the variable hits when it fits');

            // Substantive multi-step coding prompt qualifies even if txt is null
            assert.equal(shouldEmitTerseDirective(
                'Refactor the payment pipeline across src/billing.js and src/ledger.js:\n1. Extract currency rounding into a shared helper.\n2. Validate negative taxRate inputs and update all callers.',
                null,
                { terseEmitted: false },
                { terse: true },
            ), true);

            // rules/AGENTS.md compacted to <=1000B (including YAML description frontmatter) and synced with antigravityPluginRules()
            const agentsMd = readFileSync(join(REPO_ROOT, 'rules', 'AGENTS.md'), 'utf8');
            const agentsBytes = Buffer.byteLength(agentsMd, 'utf8');
            assert.ok(agentsBytes >= 480 && agentsBytes <= 1000, `rules/AGENTS.md should be 480-1000B, got ${agentsBytes}B`);
            assert.match(agentsMd, /^---\ndescription: .+\n---\n/);
            assert.equal(agentsMd.trim(), antigravityPluginRules().trim());
            assert.match(agentsMd, /Find & Read/);
            assert.match(agentsMd, /Trace & After Edits/);
            assert.match(agentsMd, /Refactors/);
            assert.doesNotMatch(agentsMd, /Plan mode/);
            assert.doesNotMatch(agentsMd, /check --diff/);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('parses colon-containing symbols in RETRIEVAL_HIT_HDR_RE, caps Turn-0 to <=3 complete spans, and downgrades #4+ to compact pointers', () => {
        // Symbols with `::` or `:` parse cleanly in recordEmittedRetrievalTextSpans
        const rendered = [
            '[plexer] targets (edit spans directly):',
            '1. Widget::render · method: src/ui/widget.cpp:L10-L14 (complete · 60L file)',
            '```',
            '10: void Widget::render() {',
            '11:   drawFrame();',
            '12: }',
            '```',
            '2. Mod:dispatch · function: lua/mod.luau:L20-L24 (complete · 80L file)',
            '```',
            '20: function Mod:dispatch(ev)',
            '21:   return ev',
            '22: end',
            '```',
            '3. Mod:L10Helper · function: lua/helper.luau:L1-L3',
            '```',
            '1: local function helper()',
            '2:   return true',
            '3: end',
            '```',
        ].join('\n');
        const seenSpans = {};
        const touched = recordEmittedRetrievalTextSpans(seenSpans, rendered);
        assert.deepEqual(touched.sort(), ['lua/helper.luau', 'lua/mod.luau', 'src/ui/widget.cpp']);
        assert.deepEqual(seenSpans['src/ui/widget.cpp'], [[10, 12]]);
        assert.deepEqual(seenSpans['lua/mod.luau'], [[20, 22]]);
        assert.deepEqual(seenSpans['lua/helper.luau'], [[1, 3]]);

        // formatRetrieval caps inlined code spans to <=3 and downgrades #4+ to compact 1-line pointers
        const mkHit = (idx, truncated = false) => ({
            title: `sym${idx} · function`,
            pointer: `src/file${idx}.js:L1-L20`,
            snippet: `function sym${idx}() { return ${idx}; }`,
            code: truncated
                ? '1: function big() {\n2:   return 1;\n… (+80 more lines; open src/file.js:L3-L82)'
                : `1: function sym${idx}() {\n2:   return ${idx};\n3: }`,
            completeSpan: !truncated,
            fileLines: 40,
        });
        const formatted = formatRetrieval({
            query: 'sym1 sym2 sym3 sym4 sym5',
            confidenceTier: 'high',
            coverage: 0.9,
            coverageStrong: 0.8,
            isEditPrompt: true,
            hits: [mkHit(1), mkHit(2), mkHit(3), mkHit(4), mkHit(5)],
        }, 5, { budgetTier: 'default' });
        const fenceCount = (formatted.match(/^```$/gm) ?? []).length / 2;
        assert.equal(fenceCount, 3, `Expected <=3 inlined source spans, got ${fenceCount}:\n${formatted}`);
        const hit4Line = formatted.split('\n').find((l) => l.startsWith('4. '));
        const hit5Line = formatted.split('\n').find((l) => l.startsWith('5. '));
        assert.ok(hit4Line && hit4Line.includes('src/file4.js:L1-L20'), `Hit #4 must be a compact pointer: ${hit4Line}`);
        assert.ok(hit5Line && hit5Line.includes('src/file5.js:L1-L20'), `Hit #5 must be a compact pointer: ${hit5Line}`);
        assert.ok(Buffer.byteLength(hit4Line, 'utf8') <= 50, `Hit #4 pointer should be ~<=45B, got ${Buffer.byteLength(hit4Line, 'utf8')}B`);

        // Half-truncated <35L secondary snippet is dropped to pointer
        const withTruncSecondary = formatRetrieval({
            query: 'sym1 sym2',
            confidenceTier: 'high',
            coverage: 0.9,
            coverageStrong: 0.8,
            isEditPrompt: true,
            hits: [mkHit(1, false), mkHit(2, true)],
        }, 4, { budgetTier: 'default' });
        const truncFences = (withTruncSecondary.match(/^```$/gm) ?? []).length / 2;
        assert.equal(truncFences, 1, 'Truncated <35L secondary snippet must be downgraded to pointer');

        // Emitted spans in formatted output parse 100% through recordEmittedRetrievalTextSpans
        const parsedSpans = {};
        const parsedFiles = recordEmittedRetrievalTextSpans(parsedSpans, formatted);
        assert.equal(parsedFiles.length, 3, 'All 3 emitted spans must parse via recordEmittedRetrievalTextSpans');
    });

    it('uses soft first-time duplicate-read handling, soft broad-exploration nudges, and skips doc/config PreToolUse widening', () => {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-pretool-w3-'));
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const codeLines = Array.from({ length: 120 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join('\n');
            const codeFile = join(repo, 'src', 'mod.js');
            writeFileSync(codeFile, codeLines);
            const mdFile = join(repo, 'README.md');
            writeFileSync(mdFile, Array.from({ length: 80 }, (_, i) => `Doc line ${i + 1}`).join('\n'));
            const jsonFile = join(repo, 'config.json');
            writeFileSync(jsonFile, JSON.stringify({ a: 1, b: 2 }, null, 2));

            // Skip AST/window widening on unindexed docs/configs (.md, .json, .toml, .yml, .txt)
            const docState = emptyAgySession();
            assert.equal(computeReadPreToolWidening({ Path: mdFile, StartLine: 1, EndLine: 20 }, repo, docState), null);
            assert.equal(computeReadPreToolWidening({ Path: jsonFile, StartLine: 1, EndLine: 5 }, repo, docState), null);

            // First-time duplicate covered read -> soft allow with clamped preview + additionalContext (NOT deny!)
            const dupState = emptyAgySession();
            dupState.seenSpans = { 'src/mod.js': [[1, 120]] };
            dupState.turn0Matched = true;
            dupState.turn0SeenKeys = ['src/mod.js'];
            const firstDup = evaluateAgyPreTool(
                { toolCall: { name: 'read_file', args: { Path: codeFile, StartLine: 1, EndLine: 100 } } },
                { repoRoot: repo, agyState: dupState, budgetTier: 'default' },
            );
            assert.equal(firstDup.decision, 'allow', 'First-time duplicate read must be soft allow, not hard deny');
            assert.ok(firstDup.overwrite && firstDup.overwrite.EndLine <= 20, 'First-time duplicate read should clamp to minimal preview');
            assert.match(firstDup.additionalContext || '', /already in context/);

            // Second identical duplicate read -> escalates to deny
            const secondDup = evaluateAgyPreTool(
                { toolCall: { name: 'read_file', args: { Path: codeFile, StartLine: 1, EndLine: 100 } } },
                { repoRoot: repo, agyState: dupState, budgetTier: 'default' },
            );
            assert.equal(secondDup.decision, 'deny', 'Repeated identical duplicate read must escalate to deny');

            // Third explicit retry -> unlocks full read
            const thirdDup = evaluateAgyPreTool(
                { toolCall: { name: 'read_file', args: { Path: codeFile, StartLine: 1, EndLine: 100 } } },
                { repoRoot: repo, agyState: dupState, budgetTier: 'default' },
            );
            assert.equal(thirdDup.decision, 'allow', 'Explicit retry after deny must unlock');

            // Broad exploration past turn 6 stays silent (no naggy exploration-budget tip or deny)
            const exploreState = emptyAgySession();
            exploreState.isEditPrompt = true;
            exploreState.preEditToolTurns = 7;
            exploreState.editTargetFiles = ['src/mod.js'];
            exploreState.seenSpans = { 'src/mod.js': [[1, 100]] };
            const gateRes = evaluateSearchAndGatePreTool({
                toolName: 'grep_search',
                toolArgs: { Query: 'something', SearchPath: repo },
                repoRoot: repo,
                agyState: exploreState,
                budgetTier: 'default',
            });
            assert.equal(gateRes, null, 'Broad exploration must not emit a naggy exploration-budget tip or deny');
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('uses thin Node launcher delegation, parent-dir dedup, and multi-host wiring in plexer-hook-run.sh', { skip: process.platform === 'win32' && 'POSIX shell launcher' }, async () => {

        const tmp = mkdtempSync(join(tmpdir(), 'plexer-hook-sh-w3-'));
        try {
            // 1. plexer-hook-run.sh delegates cleanly to plexer-hook-client.cjs over live socket and forwards PLEXER_NO_TERSE=1
            const sockPath = join(tmp, 'fake.sock');
            const fakeServer = createServer((conn) => {
                let buf = '';
                conn.on('data', (d) => {
                    buf += d.toString('utf8');
                    if (buf.includes('\n')) {
                        const req = JSON.parse(buf.split('\n')[0]);
                        const out = JSON.stringify({ ok: true, stdout: JSON.stringify({ decision: 'allow', terse: req.envFlags?.terse }) });
                        conn.end(`${out}\n`);
                    }
                });
            });
            await new Promise((r) => fakeServer.listen(sockPath, r));
            try {
                const envWithSock = {
                    ...process.env,
                    PLEXER_DAEMON_SOCK: sockPath,
                    PLEXER_NO_TERSE: '1',
                };
                delete envWithSock.PLEXER_NO_DAEMON;

                // 1a. Fast-bypass inside plexer-hook-client.cjs on Claude pre-tool-use for `git status` -> {}
                const claudeBypass = spawnSync('sh', [HOOK_RUNNER, HOOK_CLIENT, 'pre-tool-use'], {
                    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git status' } }),
                    encoding: 'utf8',
                    env: envWithSock,
                });
                assert.equal(claudeBypass.status, 0);
                assert.equal(claudeBypass.stdout.trim(), '{}');

                // 1b. Fast-bypass on Codex/Gemini pre-tool for `ls` -> {}
                const codexBypass = spawnSync('sh', [HOOK_RUNNER, HOOK_CLIENT, 'codex-pre-tool'], {
                    input: JSON.stringify({ tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'ls -la'] } }),
                    encoding: 'utf8',
                    env: envWithSock,
                });
                assert.equal(codexBypass.status, 0);
                assert.equal(codexBypass.stdout.trim(), '{}');

                const runHookAsync = (payloadObj) => new Promise((resolveDone, rejectDone) => {
                    const child = spawn('sh', [HOOK_RUNNER, HOOK_CLIENT, 'agy-post-tool'], {
                        env: envWithSock,
                        stdio: ['pipe', 'pipe', 'pipe'],
                    });
                    let stdout = '';
                    let stderr = '';
                    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
                    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
                    child.on('error', rejectDone);
                    child.on('close', (status) => resolveDone({ status, stdout, stderr }));
                    child.stdin.end(JSON.stringify(payloadObj));
                });

                // 1c. PostToolUse on read_file cleanly delegates to daemon & forwards PLEXER_NO_TERSE=1
                const postReadNormal = await runHookAsync({
                    toolCall: { name: 'read_file', args: { Path: '/tmp/a.js', StartLine: 1, EndLine: 50 }, output: 'Showing lines 1-50 of 50' },
                });
                assert.equal(postReadNormal.status, 0, postReadNormal.stderr);
                const parsedNormal = JSON.parse(postReadNormal.stdout);
                assert.equal(parsedNormal.terse, false, 'PostToolUse on read_file must delegate to daemon and forward PLEXER_NO_TERSE=1');

                // 1d. PostToolUse on read_file WITH ByteOffset also delegates cleanly
                const postReadTrunc = await runHookAsync({
                    toolCall: { name: 'read_file', args: { Path: '/tmp/a.js', ByteOffset: 46080 }, output: 'Partial read (lines 1-800)' },
                });
                assert.equal(postReadTrunc.status, 0, postReadTrunc.stderr);
                const parsed = JSON.parse(postReadTrunc.stdout);
                assert.equal(parsed.terse, false, 'Delegated PostToolUse with ByteOffset must hit daemon & forward PLEXER_NO_TERSE=1');
            } finally {
                await new Promise((r) => fakeServer.close(r));
            }

            // 2. Parent-dir `.agents/hooks.json` dedup walks up from nested subdir
            const pluginFakeDir = join(tmp, '.gemini', 'config', 'plugins', 'plexer', 'bin');
            const repoRoot = join(tmp, 'my-repo');
            const nestedDir = join(repoRoot, 'packages', 'sub', 'deep');
            mkdirSync(pluginFakeDir, { recursive: true });
            mkdirSync(join(repoRoot, '.agents'), { recursive: true });
            mkdirSync(nestedDir, { recursive: true });
            writeFileSync(join(repoRoot, '.agents', 'hooks.json'), '{"plexer":{}}');
            const fakeClient = join(pluginFakeDir, 'plexer-hook-client.cjs');
            writeFileSync(fakeClient, readFileSync(HOOK_CLIENT, 'utf8'));
            const dedupRes = spawnSync('sh', [HOOK_RUNNER, fakeClient, 'agy-pre-tool'], {
                input: JSON.stringify({ workspacePaths: [nestedDir], toolCall: { name: 'read_file', args: { Path: join(nestedDir, 'a.js') } } }),
                encoding: 'utf8',
                env: { ...process.env, PLEXER_NO_DAEMON: '1' },
            });
            assert.equal(dedupRes.status, 0, 'Parent-dir .agents/hooks.json must deduplicate and exit 0');
            assert.deepEqual(JSON.parse(dedupRes.stdout), { decision: 'allow' });

            // 3. Claude settings-merge & Codex/Gemini hooks wire plexer-hook-run.sh with plexer-hooks.cjs fallback
            const claudeCmd = mergePlexerHooks({}).merged.hooks.PreToolUse[0].hooks[0].command;
            assert.ok(claudeCmd.includes('plexer-hook-run.sh') && claudeCmd.includes('plexer-hooks.cjs'));
            const fakeHome = join(tmp, 'home');
            mkdirSync(join(fakeHome, '.codex'), { recursive: true });
            installCodexHooks(fakeHome);
            const codexHooks = JSON.parse(readFileSync(join(fakeHome, '.codex', 'hooks.json'), 'utf8')).hooks;
            assert.ok(codexHooks.PreToolUse[0].hooks[0].command.includes('plexer-hook-run.sh'));
            assert.ok(codexHooks.PreToolUse[0].hooks[0].command.includes('plexer-hooks.cjs'));
            installGeminiHooks({ repo: repoRoot });
            const gemHooks = JSON.parse(readFileSync(join(repoRoot, '.gemini', 'settings.json'), 'utf8')).hooks;
            assert.ok(gemHooks.BeforeTool[0].hooks[0].command.includes('plexer-hook-run.sh'));
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('refines exec AUTO_ELIGIBLE_RE, preserves test filter across simple pipes, keeps >180-setup failure lines, handles Codex array command, and uses plexerd edit-gen caching', async () => {
        // AUTO_ELIGIBLE_RE drops fast/tiny/bounded commands and keeps noisy test/build/unbounded runners
        for (const skip of ['ls', 'ls -la', 'git status', 'git branch -a', 'git diff', 'git log', 'python3 script.py', 'gh pr list', 'stylua src/', 'find src -name "*.js"', 'rg foo src', 'git log -n 20', 'git log -n 50']) {
            assert.equal(shouldAutoCompressCommand(skip), false, `Fast/routine command "${skip}" should NOT auto-wrap`);
        }
        for (const wrap of ['npm test', 'pytest', 'cargo test', 'tsc --noEmit', 'npx webpack', 'make all', 'cmake --build build', 'mvn test', 'gradle build', 'dotnet test', 'uv sync', 'poetry install', 'docker build .', 'kubectl get pods', 'terraform plan']) {
            assert.equal(shouldAutoCompressCommand(wrap), true, `Noisy runner "${wrap}" should auto-wrap`);
        }

        // Preserve test-filter selection across transparent pipes (| tee, | cat), keep transforming pipes generic
        assert.equal(classifyExecFilterKind('pytest -v | tee test.log'), 'tests');
        assert.equal(classifyExecFilterKind('node --test | tee /tmp/out.log'), 'tests');
        assert.equal(classifyExecFilterKind('pytest -v | grep failed'), 'generic');

        // filters/tests.js preserves failure assertions & summary even after >180 setup lines
        const setupLines = Array.from({ length: 240 }, (_, i) => `[setup] warming fixture #${i + 1} with verbose initialization details`);
        const failureLines = [
            'FAIL src/calc.test.js',
            '✖ computes discount accurately',
            'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
            'Expected: 42',
            'Actual: 99',
            '    at Context.<anonymous> (src/calc.test.js:18:10)',
            'ℹ tests 50',
            'ℹ pass 49',
            'ℹ fail 1',
        ];
        const filtered = filterTestOutput([...setupLines, ...failureLines].join('\n'), { exitCode: 1, maxBytes: 4000 });
        assert.ok(filtered.text.includes('AssertionError [ERR_ASSERTION]'), 'Failure assertion must never be dropped after >180 setup lines');
        assert.ok(filtered.text.includes('Expected: 42') && filtered.text.includes('Actual: 99'), 'Expected/Actual diff must be preserved');
        assert.ok(filtered.text.includes('ℹ fail 1'), 'Summary line must be preserved');

        // Codex array-form toolInput.command in handleHostPreTool
        const repo = mkdtempSync(join(tmpdir(), 'plexer-codex-arr-'));
        const sockDir = mkdtempSync(join(tmpdir(), 'plexer-daemon-gen-'));
        let daemon = null;
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(join(repo, 'src', 'a.js'), 'export const val = 1;\n');
            await buildGraph(repo, { force: true });

            const arrStore = new Map();
            const arrOut = JSON.parse(handleHostPreTool('codex', {
                session_id: 'codex-arr-sid',
                cwd: repo,
                tool_name: 'shell',
                tool_input: { command: ['bash', '-lc', 'pytest -v'] },
            }, { captureStdout: true, sessionStore: arrStore }));
            const updatedCmd = arrOut.hookSpecificOutput?.updatedInput?.command;
            assert.ok(Array.isArray(updatedCmd), `Array-form command must preserve array shape, got: ${JSON.stringify(updatedCmd)}`);
            assert.equal(updatedCmd[0], 'bash');
            assert.equal(updatedCmd[1], '-lc');
            assert.match(updatedCmd[2], /plexer(?:\.js)?['"]?\s+exec\b/);

            // plexerd exec_cache_get skips synchronous probeDrift when editGen unchanged, invalidates on edit hook
            const sockPath = join(sockDir, 'd.sock');
            daemon = await startDaemon({ socketPath: sockPath, idleTimeoutMs: 15_000 });
            await sendDaemonRpc(sockPath, {
                id: 1, type: 'exec_cache_set', repoRoot: repo, cmd: 'npm test',
                value: { exitCode: 0, text: 'ALL PASS', rawBytes: 8 },
            });
            // An unchanged repository should hit even when exec is the first daemon request.
            const fastHit = await sendDaemonRpc(sockPath, {
                id: 2, type: 'exec_cache_get', repoRoot: repo, cmd: 'npm test', ttlMs: 60_000,
            });
            assert.deepEqual(fastHit.hit, { exitCode: 0, text: 'ALL PASS', rawBytes: 8 }, 'exec_cache_get should skip probeDrift walk when editGen unchanged within short TTL');

            // Firing post-edit hook bumps repoEditGen and invalidates exec_cache immediately
            const postEditRes = await sendDaemonRpc(sockPath, {
                id: 3, type: 'hook', event: 'post-edit',
                input: { session_id: 'edit-gen-sid', cwd: repo, tool_name: 'Edit', tool_input: { file_path: join(repo, 'src', 'a.js'), old_string: 'val = 1', new_string: 'val = 2' } },
                envFlags: { callerCwd: repo },
            });
            assert.equal(postEditRes.ok, true);
            const afterEdit = await sendDaemonRpc(sockPath, {
                id: 4, type: 'exec_cache_get', repoRoot: repo, cmd: 'npm test', ttlMs: 60_000,
            });
            assert.equal(afterEdit.hit, null, 'exec_cache_get must miss immediately after edit hook bumps repoEditGen');
        } finally {
            if (daemon) await daemon.close();
            rmSync(agySessionPath('edit-gen-sid'), { force: true });
            rmSync(repo, { recursive: true, force: true });
            rmSync(sockDir, { recursive: true, force: true });
        }
    });

    it('defaults MCP server & host configs to --code-mode (2 tools) with --legacy-tools (10 tools) escape hatch', async () => {
        // Host MCP configs default to --code-mode and support legacyTools escape hatch
        assert.deepEqual(BIN_LAUNCH.args, ['mcp', '--code-mode']);
        const repo = mkdtempSync(join(tmpdir(), 'plexer-mcp-w3-'));
        try {
            const defaultTarget = mcpTargets(repo, ['cursor'])[0];
            assert.deepEqual(defaultTarget.entry.args, ['mcp', '--code-mode']);
            const legacyTarget = mcpTargets(repo, ['cursor'], { legacyTools: true })[0];
            assert.deepEqual(legacyTarget.entry.args, ['mcp', '--legacy-tools']);

            // Direct startMcpServer defaults to 2 tools (code-mode) and exposes 10 tools under legacyTools: true
            const queryServerTools = (optsExpr) => new Promise((resolveDone, rejectDone) => {
                const child = spawn(process.execPath, [
                    '--input-type=module',
                    '-e',
                    `import { startMcpServer } from ${JSON.stringify(join(REPO_ROOT, 'src', 'mcp', 'server.js'))}; startMcpServer(${JSON.stringify(repo)}, undefined, "test", ${optsExpr});`,
                ], { stdio: ['pipe', 'pipe', 'pipe'] });
                let out = '';
                child.stdout.on('data', (d) => { out += d.toString('utf8'); });
                child.on('error', rejectDone);
                child.on('close', () => {
                    const msgs = out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
                    resolveDone(msgs.find((m) => m.id === 2)?.result?.tools ?? []);
                });
                child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
                child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
                child.stdin.end();
            });

            const defaultTools = await queryServerTools('{}');
            assert.deepEqual(defaultTools.map((t) => t.name), ['plexer_batch', 'plexer_edit']);

            const legacyTools = await queryServerTools('{ legacyTools: true }');
            assert.equal(legacyTools.length, 10);
            assert.ok(legacyTools.some((t) => t.name === 'plexer_find_code'));
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('supports opt-in qualityProfile: "high" budgets (~8-10 KB) and relaxed exploreEditStage1At without altering defaults', async () => {
        const tmp = mkdtempSync(join(tmpdir(), 'plexer-quality-optin-'));
        const repo = join(tmp, 'repo');
        const cfgFile = join(tmp, 'global-config.json');
        mkdirSync(join(repo, 'src'), { recursive: true });
        try {
            // Defaults remain 100% unchanged
            const defCfg = loadMiddlewareConfig(repo, { globalPath: cfgFile, env: {} });
            assert.equal(defCfg.qualityProfile, 'auto', 'unset qualityProfile auto-detects the tier from effort/model');
            assert.equal(defCfg.exploreEditStage1At, 4);
            assert.equal(resolveHookBudgets({ qualityProfile: defCfg.qualityProfile }), HOOK_BUDGETS);
            assert.equal(resolveHookBudgets({ input: { effort: 'xhigh' }, qualityProfile: defCfg.qualityProfile }), HIGH_HOOK_BUDGETS);

            // Opt-in via global config and env overrides
            setMiddlewareConfigValue('qualityProfile', 'high', { global: true, globalPath: cfgFile });
            setMiddlewareConfigValue('exploreEditStage1At', '6', { global: true, globalPath: cfgFile });
            setMiddlewareConfigValue('exploreGuard', 'true', { global: true, globalPath: cfgFile });
            const highCfg = loadMiddlewareConfig(repo, { globalPath: cfgFile, env: {} });
            assert.equal(highCfg.qualityProfile, 'high');
            assert.equal(highCfg.exploreEditStage1At, 6);

            const envOverride = loadMiddlewareConfig(repo, {
                globalPath: cfgFile,
                env: { PLEXER_QUALITY_PROFILE: 'default', PLEXER_EXPLORE_EDIT_STAGE1_AT: '5' },
            });
            assert.equal(envOverride.qualityProfile, 'default');
            assert.equal(envOverride.exploreEditStage1At, 5);

            // Budget resolution honors an explicit qualityProfile: 'high' over auto-detected compact models
            assert.equal(resolveHookBudgets({ qualityProfile: 'high' }), HIGH_HOOK_BUDGETS);
            assert.equal(resolveHookBudgets({ narrowPrompt: true, qualityProfile: 'high' }), HIGH_NARROW_HOOK_BUDGETS);
            assert.equal(resolveHookBudgets({ input: { model: 'frontier-b-flash' }, qualityProfile: 'auto' }), COMPACT_HOOK_BUDGETS);
            assert.equal(resolveHookBudgets({ input: { model: 'frontier-b-flash' }, qualityProfile: 'high' }), HIGH_HOOK_BUDGETS);
            assert.ok(HIGH_HOOK_BUDGETS.qaMergedBytes >= 7000 && HIGH_HOOK_BUDGETS.qaMergedBytes <= 10000);
            assert.ok(HIGH_HOOK_BUDGETS.editTotalBytes >= 7000 && HIGH_HOOK_BUDGETS.editTotalBytes <= 10000);

            // An edit of two 3.3 KB functions shows source of both within the high budget
            const bigRepo = join(tmp, 'big');
            mkdirSync(join(bigRepo, 'src'), { recursive: true });
            const bigFunction = (name, word) => `export function ${name}(v) {\n${Array.from({ length: 20 }, (_, i) => `    const ${word}${i} = v * ${i}; // ${word.repeat(26)}`).join('\n')}\n    return v;\n}\n`;
            writeFileSync(join(bigRepo, 'src', 'a.js'), bigFunction('settleLedger', 'entry'));
            writeFileSync(join(bigRepo, 'src', 'b.js'), bigFunction('closeInvoice', 'total'));
            await buildGraph(bigRepo, { force: true });
            const bigHits = queryPromptContext(bigRepo, 'Update `settleLedger` in `src/a.js` and `closeInvoice` in `src/b.js` to round the result.', { qualityProfile: 'high' }).hits;
            for (const file of ['src/a.js', 'src/b.js']) {
                assert.ok(bigHits.some((h) => h.pointer === `${file}:L1-L23` && h.code), `high qualityProfile must show source of ${file}`);
            }
            assert.ok(bigHits.reduce((sum, h) => sum + Buffer.byteLength(h.code ?? ''), 0) <= HIGH_HOOK_BUDGETS.editTotalBytes);

            // exploreGuard respects opt-in exploreEditStage1At: 6 (silent turns 1..5, fires at 6, stage 2 at 10)
            writeFileSync(join(repo, 'src', 'billing.js'), 'export function calcTax(v) { return v * 0.1; }\n');
            await buildGraph(repo, { force: true });
            const store = new Map();
            await handleAgyPreInvocation({
                conversationId: 'optin-guard-sid',
                workspacePaths: [repo],
                initialNumSteps: 1,
                modelName: 'frontier-a-high',
                prompt: 'Update `calcTax` in `src/billing.js` to accept an optional rate parameter.',
            }, { captureStdout: true, sessionStore: store, globalConfigPath: cfgFile });

            let stage1Msg = '';
            for (let turn = 1; turn <= 6; turn++) {
                const raw = await handleAgyPreInvocation({
                    conversationId: 'optin-guard-sid',
                    workspacePaths: [repo],
                    initialNumSteps: 1 + turn,
                    modelName: 'frontier-a-high',
                }, { captureStdout: true, sessionStore: store, globalConfigPath: cfgFile });
                const parsed = JSON.parse(raw);
                const msg = parsed.injectSteps?.[0]?.systemMessage?.systemMessage || '';
                if (turn < 6) assert.equal(msg, '', `edit exploreGuard with exploreEditStage1At=6 must be silent on turn ${turn}`);
                else stage1Msg = msg;
            }
            assert.match(stage1Msg, /\[plexer\] 6 exploration turns elapsed with 0 edits/);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
