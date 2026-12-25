import '../helpers/surface-helpers.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph } from '../../src/graph/build.js';
import { loadGraphCached } from '../../src/context/graph-store.js';
import { extractFile, languageOf, warmDepthGrammars } from '../../src/graph/extract.js';
import { resolveEdges } from '../../src/graph/resolve.js';
import { pinnedHits, resolveNamedDefinitions } from '../../src/hooks/prompt/claude-pin.js';
import { formatBlastRadius } from '../../src/hooks/format.js';
import { ask } from '../../src/ask/ask.js';
import {
    COMPACT_HOOK_BUDGETS,
    COMPACT_NARROW_HOOK_BUDGETS,
    DEFAULT_NARROW_HOOK_BUDGETS,
    HIGH_HOOK_BUDGETS,
    HOOK_BUDGETS,
    resolveBudgetTier,
    isNarrowPrompt,
    resolveHookBudgets,
} from '../../src/hooks/prompt/budget.js';
import { handleAgyPreInvocation, handleSessionStartHook, runSharedTurn0Query } from '../../src/hooks/engine/turn0.js';
import { filterDirsForExternalSubagentPrompt, isReadOnlySubagentInput } from '../../src/hooks/agy/subagent.js';
import { computeReadPreToolWidening, evaluateAgyPreTool, evaluateSearchAndGatePreTool } from '../../src/hooks/engine/pre-tool.js';

describe('Track A Regressions & Large-Repo Fixes', () => {
    it('extracts Python class signals/fields, dotted bindings, chained attribute refs, and pins callers', async () => {
        await warmDepthGrammars([languageOf('a.py')]);
        const tmp = mkdtempSync(join(tmpdir(), 'plexer-py-sig-'));
        try {
            mkdirSync(join(tmp, 'pkg'), { recursive: true });
            writeFileSync(
                join(tmp, 'pkg', 'proc.py'),
                [
                    'class GUIProcess:',
                    '    error = pyqtSignal(int)',
                    '    def start(self, cmd):',
                    '        pass',
                ].join('\n') + '\n',
            );
            writeFileSync(
                join(tmp, 'pkg', 'editor.py'),
                [
                    'from . import proc',
                    'class Editor:',
                    '    def __init__(self):',
                    '        self._proc = None',
                    '    def launch(self):',
                    '        self._proc = proc.GUIProcess()',
                    '        self._proc.error.connect(self.on_err)',
                    '    def on_err(self, err):',
                    '        pass',
                ].join('\n') + '\n',
            );
            await buildGraph(tmp);
            const g = loadGraphCached(join(tmp, 'plexer'));
            const errField = g.nodes.find((n) => n.id === 'pkg/proc.py#GUIProcess.error');
            assert.ok(errField, 'GUIProcess.error field node must be extracted');
            assert.equal(errField.kind, 'field');
            assert.equal(errField.owner, 'GUIProcess');

            const refEdge = g.edges.find(
                (e) => e.source === 'pkg/editor.py#Editor.launch' && e.target === 'pkg/proc.py#GUIProcess.error' && e.relation === 'references',
            );
            assert.ok(refEdge, 'chained self._proc.error.connect must resolve references edge to GUIProcess.error');

            const pins = pinnedHits(tmp, g, 'Rename `GUIProcess.error` signal to `error_occurred`', { budgetBytes: 4000, contiguous: true });
            assert.equal(pins.length, 1);
            assert.match(pins[0].code, /caller in pkg\/editor\.py:L\d+-L\d+/);
            assert.ok(pins[0].code.includes('self._proc.error.connect'));
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('extracts and pins multi-segment CommonJS namespace methods like SocketUser.reset.send', async () => {
        await warmDepthGrammars([languageOf('a.js')]);
        const ex = extractFile(
            'src/socket.io/user.js',
            [
                'const SocketUser = {};',
                'SocketUser.reset = {};',
                'SocketUser.reset.send = async function (socket, email) {',
                '    return email;',
                '};',
                'module.exports = SocketUser;',
            ].join('\n'),
        );
        const methodNode = ex.nodes.find((n) => n.id === 'src/socket.io/user.js#SocketUser.reset.send');
        assert.ok(methodNode, 'dotted namespace method must retain SocketUser.reset owner');
        assert.equal(methodNode.owner, 'SocketUser.reset');
        assert.equal(methodNode.kind, 'method');

        const pins = resolveNamedDefinitions({ nodes: ex.nodes, edges: resolveEdges(ex.nodes, ex.rawEdges) }, 'Check `SocketUser.reset.send` behavior');
        assert.equal(pins.length, 1);
        assert.equal(pins[0].node.id, 'src/socket.io/user.js#SocketUser.reset.send');
    });

    it('emits contiguous verbatim slices on editEnvelope without mid-body omitted gaps', async () => {
        await warmDepthGrammars([languageOf('a.ts')]);
        const tmp = mkdtempSync(join(tmpdir(), 'plexer-edit-slice-'));
        try {
            mkdirSync(join(tmp, 'src'), { recursive: true });
            const lines = ['export function longMigrate(input: string) {'];
            for (let i = 1; i <= 75; i++) {
                lines.push(i === 58 ? '    const targetEncryptionKey = input.trim();' : `    const step_${i} = ${i};`);
            }
            lines.push('    return targetEncryptionKey;', '}');
            writeFileSync(join(tmp, 'src', 'migrate.ts'), lines.join('\n') + '\n');
            await buildGraph(tmp);

            const res = ask(tmp, 'Update longMigrate targetEncryptionKey trimming', { source: true, editEnvelope: true });
            assert.ok(res.hits.length > 0 && res.hits[0].code);
            assert.equal(res.hits[0].code.includes('omitted)'), false, 'editEnvelope must not emit gapped omitted markers');
            assert.ok(res.hits[0].code.includes('targetEncryptionKey'));
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('allocates fair per-file pin budget across distinct target files without starvation', () => {
        const tmp = mkdtempSync(join(tmpdir(), 'plexer-fair-pin-'));
        try {
            mkdirSync(join(tmp, 'src'), { recursive: true });
            const bodyA = ['export function alphaHandler(x) {', ...Array.from({ length: 35 }, (_, i) => `    const lineA_${i} = x + ${i};`), '    return lineA_0;', '}'].join('\n');
            const bodyB = ['export function betaHandler(y) {', ...Array.from({ length: 20 }, (_, i) => `    const lineB_${i} = y + ${i};`), '    return lineB_0;', '}'].join('\n');
            writeFileSync(join(tmp, 'src', 'a.js'), bodyA + '\n');
            writeFileSync(join(tmp, 'src', 'b.js'), bodyB + '\n');
            const graph = {
                nodes: [
                    { id: 'src/a.js', kind: 'file', path: 'src/a.js', span: 'L1-L38' },
                    { id: 'src/a.js#alphaHandler', name: 'alphaHandler', kind: 'function', path: 'src/a.js', span: 'L1-L38', exported: true },
                    { id: 'src/b.js', kind: 'file', path: 'src/b.js', span: 'L1-L23' },
                    { id: 'src/b.js#betaHandler', name: 'betaHandler', kind: 'function', path: 'src/b.js', span: 'L1-L23', exported: true },
                ],
                edges: [],
            };
            const hits = pinnedHits(tmp, graph, 'Update `alphaHandler` and `betaHandler`', { budgetBytes: 1500, maxPins: 3, contiguous: true });
            const paths = new Set(hits.map((h) => h.pointer.split(':')[0]));
            assert.equal(paths.has('src/a.js'), true);
            assert.equal(paths.has('src/b.js'), true, 'second pinned file must not be starved by first file');
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('resolves compact, default, and high capability-tier budgets', () => {
        assert.equal(resolveBudgetTier({ modelName: 'frontier-b-low' }), 'compact');
        assert.equal(resolveBudgetTier({ modelName: 'frontier-b-flash' }), 'compact');
        assert.equal(resolveBudgetTier({ modelName: 'orchestrator-frontier-a-b-high' }), 'high');
        assert.equal(resolveBudgetTier({ modelName: 'frontier-a-medium' }), 'default');
        assert.equal(isNarrowPrompt('Fix timeout check in `timeoutFor`'), true);
        assert.equal(
            isNarrowPrompt(
                'Working directory: /tmp/plexer-ab/repo\n\nFix timeout check in `timeoutFor`.\n\nConstraints:\n- Keep changes minimal.\n- Run tests to verify the change.',
            ),
            true,
            'boilerplate preambles must not disqualify short single-target narrow prompts',
        );
        assert.equal(isNarrowPrompt('Update all callers across the repo for `timeoutFor`'), false);

        assert.equal(resolveHookBudgets({ budgetTier: 'compact', narrowPrompt: true }), COMPACT_NARROW_HOOK_BUDGETS);
        assert.equal(resolveHookBudgets({ budgetTier: 'compact' }), COMPACT_HOOK_BUDGETS);
        assert.equal(resolveHookBudgets({ budgetTier: 'default', narrowPrompt: true }), DEFAULT_NARROW_HOOK_BUDGETS);
        assert.equal(resolveHookBudgets({ budgetTier: 'default' }), HOOK_BUDGETS);
        assert.equal(resolveHookBudgets({ budgetTier: 'high' }), HIGH_HOOK_BUDGETS);
    });

    it('suppresses SessionStart orientation, Claude shell rewrites, and Turn-6 Orchestrator planning hard-deny', async () => {
        const tmp = mkdtempSync(join(tmpdir(), 'plexer-hooks-a-'));
        try {
            mkdirSync(join(tmp, 'src'), { recursive: true });
            mkdirSync(join(tmp, 'plexer', '.cache'), { recursive: true });
            writeFileSync(join(tmp, 'src', 'mod.js'), 'export function foo() { return 1; }\n');
            await buildGraph(tmp);

            const ssOut = await handleSessionStartHook({ cwd: tmp, session_id: 's1' }, { captureStdout: true });
            assert.equal(ssOut, '');

            const agyState = {
                isEditPrompt: true,
                editedInPrompt: false,
                preEditToolTurns: 7,
                lastObservedModel: 'orchestrator-frontier-a-b-xhigh',
                editTargetFiles: ['src/mod.js'],
                seenSpans: { 'src/mod.js': [[1, 1]] },
            };
            const preRes = evaluateAgyPreTool(
                { toolCall: { name: 'grep_search', args: { Query: 'foo', SearchPath: tmp } } },
                { repoRoot: tmp, agyState, budgetTier: 'default' },
            );
            assert.equal(preRes.decision, 'allow', 'unconfirmed high/xhigh Orchestrator Turn-6 search must allow silently');
            assert.equal(preRes.additionalContext, undefined);

            const claudeShell = evaluateAgyPreTool(
                { toolCall: { name: 'Bash', args: { command: 'sed -n "1,5p" src/mod.js' } } },
                { repoRoot: tmp, agyState: {}, budgetTier: 'compact', hostKind: 'claude' },
            );
            assert.equal(claudeShell.decision, 'allow');
            assert.match(String(claudeShell.overwrite?.command ?? ''), /(?:\bplexer|plexer\.js['"]?)\s+read\b/, 'Claude profile must rewrite shell file-slice reads to plexer read');

            // HH-008: shell-edit guard is vendor-neutral (denies first attempt, allows immediate retry).
            const claudeGateState = {};
            const claudeGateGraph = () => ({ nodes: [{ id: 'src/mod.js', path: 'src/mod.js', kind: 'file', span: 'L1-L1' }], edges: [] });
            const claudeGate = evaluateSearchAndGatePreTool({
                toolName: 'Bash',
                toolArgs: { command: "sed -i 's/1/2/' src/mod.js" },
                repoRoot: tmp,
                agyState: claudeGateState,
                budgetTier: 'compact',
                getGraph: claudeGateGraph,
            });
            assert.equal(claudeGate?.decision, 'deny');
            assert.equal(evaluateSearchAndGatePreTool({
                toolName: 'Bash',
                toolArgs: { command: "sed -i 's/1/2/' src/mod.js" },
                repoRoot: tmp,
                agyState: claudeGateState,
                budgetTier: 'compact',
                getGraph: claudeGateGraph,
            }), null);

            const g = {
                nodes: [
                    { id: 'src/a.js', kind: 'file', path: 'src/a.js', span: 'L1-L2' },
                    { id: 'src/a.js#x', name: 'x', kind: 'function', path: 'src/a.js', span: 'L1-L2' },
                    { id: 'src/b.js', kind: 'file', path: 'src/b.js', span: 'L1-L2' },
                    { id: 'src/b.js#y', name: 'y', kind: 'function', path: 'src/b.js', span: 'L1-L2' },
                ],
                edges: [{ source: 'src/b.js#y', target: 'src/a.js#x', relation: 'calls' }],
            };
            formatBlastRadius(g, 'src/a.js', 8, tmp);
            assert.ok(g._basenameCounts instanceof Map, 'formatBlastRadius must cache _basenameCounts');

            writeFileSync(join(tmp, 'src', 'a.js'), 'export function parseInvoice(text) { return text.trim(); }\n');
            writeFileSync(join(tmp, 'src', 'b.js'), "import { parseInvoice as read } from './a.js';\n\nexport function nightly(text) { return read(text); }\n");
            await buildGraph(tmp);
            assert.ok(ask(tmp, 'parse invoice').hits.some((h) => h.id === 'src/b.js#nightly'), 'ask must also list the caller of a matching function');
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('exempts read-only audit/research subagents and read-only prompts from 0-edit exploration budget gates', async () => {
        for (const agentName of ['research', 'code-reviewer', 'lang-reviewer', 'ui-verifier', 'security-auditor']) {
            assert.equal(isReadOnlySubagentInput({ agentName }), true, `${agentName} must be detected as read-only`);
        }
        assert.equal(isReadOnlySubagentInput({ role: 'Codebase Researcher' }), true);
        assert.equal(isReadOnlySubagentInput({}, 'You are @archaeologist (READ-ONLY on the repo). Do NOT edit any repo files.'), true);
        assert.equal(isReadOnlySubagentInput({}, 'Audit every invariant; never modify workspace files.'), true);
        assert.equal(isReadOnlySubagentInput({ agentName: 'worker' }, 'Fix the bug in src/mod.js'), false);

        const tmp = mkdtempSync(join(tmpdir(), 'plexer-ro-exempt-'));
        try {
            mkdirSync(join(tmp, 'src'), { recursive: true });
            mkdirSync(join(tmp, 'plexer', '.cache'), { recursive: true });
            writeFileSync(join(tmp, 'src', 'mod.js'), 'export function foo() { return 1; }\n');
            await buildGraph(tmp);

            const directRoleState = {
                isEditPrompt: true,
                editedInPrompt: false,
                preEditToolTurns: 12,
                editTargetFiles: ['src/mod.js'],
                seenSpans: { 'src/mod.js': [[1, 1]] },
            };
            const directRes = evaluateAgyPreTool(
                { agentName: 'lang-reviewer', toolCall: { name: 'grep_search', args: { Query: 'foo', SearchPath: tmp } } },
                { repoRoot: tmp, agyState: directRoleState, budgetTier: 'default' },
            );
            assert.equal(directRes.decision, 'allow');
            assert.equal(directRes.additionalContext, undefined, 'lang-reviewer must not receive exploration-budget nudge');
            assert.equal(directRoleState.isReadOnlySubagent, true, 'read-only role must persist on agyState');

            const sessionStore = new Map();
            const sid = 'ro-subagent-persist';
            await handleAgyPreInvocation(
                { conversationId: sid, workspacePaths: [tmp], prompt: 'You are @prover (READ-ONLY on the repo). Catalog every bug ever fixed in src/mod.js; Do NOT edit any repo files.' },
                { captureStdout: true, sessionStore },
            );
            const st = sessionStore.get(sid);
            assert.equal(st?.isReadOnlySubagent, true, 'Turn-0 read-only brief must persist isReadOnlySubagent');
            assert.equal(st?.isEditPrompt, false, 'Turn-0 read-only brief must not mark isEditPrompt');

            st.preEditInvocations = 10;
            st.preEditToolTurns = 10;
            st.editTargetFiles = ['src/mod.js'];
            st.seenSpans = { 'src/mod.js': [[1, 1]] };
            const followUp = await handleAgyPreInvocation(
                { conversationId: sid, workspacePaths: [tmp] },
                { captureStdout: true, sessionStore },
            );
            assert.doesNotMatch(followUp, /exploration turns elapsed with 0 edits/i);
            const preAfter = evaluateAgyPreTool(
                { toolCall: { name: 'grep_search', args: { Query: 'foo', SearchPath: tmp } } },
                { repoRoot: tmp, agyState: st, budgetTier: 'default' },
            );
            assert.equal(preAfter.additionalContext, undefined, 'persisted isReadOnlySubagent must suppress PreToolUse exploration budget');
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('detects read-only audit/research briefs and transcript step-0 metadata without misclassifying edit prompts, and skips CWD Turn-0 on external paths', async () => {
        // Prompt-based read-only detection (Audit ... Report:, Research ... Return a crisp report, Stay read-only)
        assert.equal(isReadOnlySubagentInput({}, 'Audit /tmp/other-repo/src/server.js for stale links.\nReport:\n1. broken links\n2. dead exports'), true);
        assert.equal(isReadOnlySubagentInput({}, 'Research how hook dispatch works in /tmp/other-repo. Return a crisp, evidence-backed report.'), true);
        assert.equal(isReadOnlySubagentInput({}, 'Stay read-only and inspect src/mod.js for regressions.'), true);
        assert.equal(isReadOnlySubagentInput({}, 'Inspect src/mod.js without editing files.'), true);

        // Edit prompts MUST NOT be misclassified as read-only
        assert.equal(isReadOnlySubagentInput({}, 'Audit and fix the bug in src/mod.js. Return a concise report.'), false);
        assert.equal(isReadOnlySubagentInput({}, 'Research caching approaches and implement one in src/cache.js. Return a crisp report.'), false);
        assert.equal(isReadOnlySubagentInput({}, 'Review src/mod.js. Patch any edge cases and update tests. Report:'), false);
        assert.equal(isReadOnlySubagentInput({}, 'Apply fixes strictly inside src/mod.js. Do not edit files outside src/mod.js. Return a summary report.'), false);

        const cwdRepo = mkdtempSync(join(tmpdir(), 'plexer-cwd-ro-'));
        const extDir = mkdtempSync(join(tmpdir(), 'plexer-ext-ro-'));
        try {
            mkdirSync(join(cwdRepo, 'src'), { recursive: true });
            mkdirSync(join(extDir, 'src'), { recursive: true });
            writeFileSync(join(cwdRepo, 'src', 'billing.js'), 'export function computeInvoiceTotal(x) { return x * 2; }\n');
            writeFileSync(join(extDir, 'src', 'billing.js'), 'export function computeInvoiceTotal(x) { return x * 3; }\n');
            await buildGraph(cwdRepo);

            // Transcript step-0 read-only persona / tool metadata detection
            const txReadOnly = join(extDir, 'tx-ro.jsonl');
            writeFileSync(txReadOnly, [
                JSON.stringify({ step_index: 0, role: 'system', content: '<Research (`research`)>\nYou operate with read-only tools.' }),
                JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `[Message] sender=parent content=Check ${join(extDir, 'src', 'billing.js')} for computeInvoiceTotal.` }),
            ].join('\n') + '\n');
            assert.equal(isReadOnlySubagentInput({ transcriptPath: txReadOnly }, ''), true);

            const txToolsReadOnly = join(extDir, 'tx-tools-ro.jsonl');
            writeFileSync(txToolsReadOnly, JSON.stringify({ step_index: 0, role: 'system', tools: ['read_file', 'grep_search', 'send_message'] }) + '\n');
            assert.equal(isReadOnlySubagentInput({ transcriptPath: txToolsReadOnly }, ''), true);
            const txToolsWithShell = join(extDir, 'tx-tools-shell.jsonl');
            writeFileSync(txToolsWithShell, JSON.stringify({ step_index: 0, role: 'system', tools: ['read_file', 'grep_search', 'run_command', 'send_message'] }) + '\n');
            assert.equal(isReadOnlySubagentInput({ transcriptPath: txToolsWithShell }, ''), false, 'run_command can mutate files so it is not read-only');

            const txDirectUser = join(extDir, 'tx-user.jsonl');
            writeFileSync(txDirectUser, JSON.stringify({ step_index: 0, role: 'user', content: 'Fix the research subagent bug in src/billing.js' }) + '\n');
            assert.equal(isReadOnlySubagentInput({ transcriptPath: txDirectUser }, 'Fix the research subagent bug in src/billing.js'), false);

            // External-path Turn-0 skip: read-only subagent targeting external absolute path must NOT inject CWD files
            const extFilter = filterDirsForExternalSubagentPrompt(`Audit ${join(extDir, 'src', 'billing.js')} for computeInvoiceTotal. Report:`, [cwdRepo]);
            assert.equal(extFilter.hasExternalPaths, true);
            assert.deepEqual(extFilter.matchingDirs, []);

            const sessionStore = new Map();
            const sid = 'ro-external-skip';
            const turn0Out = await handleAgyPreInvocation(
                {
                    conversationId: sid,
                    workspacePaths: [cwdRepo],
                    modelName: 'claude-opus-4-xhigh',
                    prompt: `Audit ${join(extDir, 'src', 'billing.js')} for computeInvoiceTotal drift. Return a crisp, evidence-backed report.`,
                },
                { captureStdout: true, sessionStore },
            );
            assert.equal(turn0Out.trim(), '{}', 'external-path read-only audit must not inject CWD Turn-0 context');
            const st = sessionStore.get(sid);
            assert.equal(st?.isReadOnlySubagent, true);
            assert.equal(st?.isEditPrompt, false);
            assert.deepEqual(st?.editTargetFiles, []);

            // Stage-1 and Stage-2 explore-guard nudges MUST NEVER fire on read-only subagent
            st.preEditInvocations = 10;
            st.preEditToolTurns = 10;
            st.turn0Matched = true;
            st.turn0Delivered = true;
            st.editTargetFiles = ['src/billing.js'];
            const stageCheck = await handleAgyPreInvocation(
                { conversationId: sid, workspacePaths: [cwdRepo], modelName: 'claude-opus-4-xhigh' },
                { captureStdout: true, sessionStore },
            );
            assert.doesNotMatch(stageCheck, /apply your edits|exit_plan_mode|exploration turns elapsed/i);

            // Direct runSharedTurn0Query also skips external-only read-only subagent prompts, while still serving in-workspace paths
            const directExternal = runSharedTurn0Query({
                indexedDirs: [cwdRepo],
                rawPrompt: `Research computeInvoiceTotal in ${join(extDir, 'src', 'billing.js')}. Return a crisp report.`,
                input: {},
                agyState: {},
            });
            assert.equal(directExternal, null);

            const directLocal = runSharedTurn0Query({
                indexedDirs: [cwdRepo],
                rawPrompt: `Research computeInvoiceTotal in ${join(cwdRepo, 'src', 'billing.js')}. Return a crisp report.`,
                input: {},
                agyState: {},
            });
            assert.ok(typeof directLocal === 'string' && directLocal.includes('billing.js'), 'in-workspace read-only audit still receives relevant Turn-0 context');
        } finally {
            rmSync(cwdRepo, { recursive: true, force: true });
            rmSync(extDir, { recursive: true, force: true });
        }
    });

    it('caps PreToolUse read_file EndLine AST snapping to <= +25 lines and <= 25% of requested span', async () => {
        const tmp = mkdtempSync(join(tmpdir(), 'plexer-read-snap-cap-'));
        try {
            mkdirSync(join(tmp, 'src'), { recursive: true });
            // Construct a 320-line module with controlled symbol boundaries:
            // - header comments L1-L28
            // - fnShortCut L29-L48 (cuts at EndLine=40 by +8L <= 25% of 40 = 10)
            // - fnWideCut L50-L168 (cuts at EndLine=150 by +18L <= min(25, 37))
            // - fnHugeTail L170-L310 (cuts at EndLine=120/150/200 by >25L)
            const lines = [];
            for (let i = 1; i <= 28; i++) lines.push(`// pad ${i}`);
            lines.push('export function fnShortCut(a) {'); // L29
            for (let i = 30; i <= 47; i++) lines.push(`    const s_${i} = a + ${i};`);
            lines.push('    return s_47; }'); // L48
            lines.push(''); // L49
            lines.push('export function fnMediumCut(b) {'); // L50
            for (let i = 51; i <= 167; i++) lines.push(`    const m_${i} = b + ${i};`);
            lines.push('    return m_167; }'); // L168
            lines.push(''); // L169
            lines.push('export function fnHugeTail(c) {'); // L170
            for (let i = 171; i <= 309; i++) lines.push(`    const h_${i} = c + ${i};`);
            lines.push('    return h_309; }'); // L310
            const modPath = join(tmp, 'src', 'bounded.js');
            writeFileSync(modPath, `${lines.join('\n')}\n`);
            await buildGraph(tmp);

            // 1. EndLine=150 cuts fnMediumCut (ends L168: +18L <= 25 and <= 25% of 150) -> snaps cleanly to 168
            const snapSmallMargin = computeReadPreToolWidening(
                { Path: modPath, StartLine: 1, EndLine: 150 },
                tmp,
                { seenSpans: {}, fileSliceCounts: {}, lastFileReadEnd: {}, isEditPrompt: true },
            );
            assert.ok(snapSmallMargin, 'small +18L boundary margin should snap cleanly');
            assert.equal(snapSmallMargin.startLine, 1);
            assert.equal(snapSmallMargin.endLine, 168);

            // 2. EndLine=120 cuts fnMediumCut (ends L168: +48L > 25 and > 25% of 120) -> MUST NOT expand to 168 or 240
            const noHuge120 = computeReadPreToolWidening(
                { Path: modPath, StartLine: 1, EndLine: 120 },
                tmp,
                { seenSpans: {}, fileSliceCounts: {}, lastFileReadEnd: {}, isEditPrompt: true },
            );
            assert.equal(noHuge120, null, '1..120 must not expand by +48L or to 240');

            // 3. EndLine=200 cuts fnHugeTail (ends L310: +110L > 25) -> MUST NOT expand
            const noHuge200 = computeReadPreToolWidening(
                { Path: modPath, StartLine: 1, EndLine: 200 },
                tmp,
                { seenSpans: {}, fileSliceCounts: {}, lastFileReadEnd: {}, isEditPrompt: true },
            );
            assert.equal(noHuge200, null, '1..200 must not expand into 310L tail');

            // 4. EndLine=40 cuts fnShortCut (ends L48: +8L <= 25% of 40 = 10) -> snaps to 48
            const snap40 = computeReadPreToolWidening(
                { Path: modPath, StartLine: 1, EndLine: 40 },
                tmp,
                { seenSpans: {}, fileSliceCounts: {}, lastFileReadEnd: {} },
            );
            assert.ok(snap40 && snap40.startLine === 1 && snap40.endLine === 48, `expected 1..40 -> 1..48, got ${JSON.stringify(snap40)}`);

            // 5. EndLine=32 cuts fnShortCut (ends L48: +16L > 25% of 32 = 8) -> MUST NOT expand by +50%
            const noSnap32 = computeReadPreToolWidening(
                { Path: modPath, StartLine: 1, EndLine: 32 },
                tmp,
                { seenSpans: {}, fileSliceCounts: {}, lastFileReadEnd: {} },
            );
            assert.equal(noSnap32, null, '1..32 must not expand by +16L (>25% ratio cap)');
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
