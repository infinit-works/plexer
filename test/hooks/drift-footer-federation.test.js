import '../helpers/surface-helpers.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildGraph } from '../../src/graph/build.js';
import { splitWorkspace } from '../../src/workspace/workspace.js';
import { loadGraphCached } from '../../src/context/graph-store.js';
import { contextDirFor } from '../../src/util/paths.js';
import { collectCoupledArtifacts, formatCoupledFooter } from '../../src/hooks/engine/drift-links.js';
import { computeCoEditPointers, searchPromptContext } from '../../src/hooks/prompt/search.js';
import { TERSE_DIRECTIVE } from '../../src/hooks/prompt/terse.js';
import { formatRetrieval } from '../../src/hooks/format.js';
import { mergePlexerHooks } from '../../src/claude/settings-merge.js';
import { installCodexHooks } from '../../src/hosts/codex-hooks.js';
import { handleAgyPreInvocation, refreshWorkspaceDirs } from '../../src/hooks/engine/turn0.js';
import { buildPostEditGuardAdvisory, handleAgyPostTool, handleHostPostTool } from '../../src/hooks/engine/post-tool.js';
import { rewriteShellExplorationCommand } from '../../src/hooks/agy/shell-rewrite.js';
import { shouldAutoCompressCommand } from '../../src/exec/compress.js';
import { PLEXER_CODE_MODE_TOOL_NAMES, isPlexerMcpTool } from '../../src/mcp/tool-names.js';
import { WORKSPACE_BATCH_OP_TO_TOOL } from '../../src/mcp/workspace-tools.js';
import { callTool } from '../../src/mcp/tools.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK_RUNNER = join(REPO_ROOT, 'bin', 'plexer-hook-run.sh');
const HOOK_CLIENT = join(REPO_ROOT, 'bin', 'plexer-hook-client.cjs');

function makeTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

function makeSyntheticArtifactGraph() {
    const nodes = [
        { id: 'src/billing.js', name: 'billing.js', kind: 'file', path: 'src/billing.js', span: 'L1-L20' },
        { id: 'src/billing.js::computeInvoiceTotal', name: 'computeInvoiceTotal', kind: 'function', path: 'src/billing.js', span: 'L1-L10' },
        { id: 'src/index.js', name: 'index.js', kind: 'file', path: 'src/index.js', span: 'L1-L5' },
        { id: '.github/workflows/ci.yml', name: 'ci.yml', kind: 'workflow', path: '.github/workflows/ci.yml', artifact: true },
        { id: 'package.json', name: 'package.json', kind: 'manifest', path: 'package.json', artifact: true },
        { id: 'db/invoices.sql', name: 'invoices.sql', kind: 'config', path: 'db/invoices.sql', artifact: true },
        { id: 'public/invoice.css', name: 'invoice.css', kind: 'asset', path: 'public/invoice.css', artifact: true },
        { id: 'docs/billing.md', name: 'billing.md', kind: 'doc', path: 'docs/billing.md', artifact: true },
    ];
    const edges = [
        { source: 'src/index.js', target: 'src/billing.js', relation: 'reexports' },
        { source: '.github/workflows/ci.yml', target: 'src/index.js', relation: 'workflow_link', sites: [12], rawRef: 'src/index.js' },
        { source: 'package.json', target: 'src/billing.js', relation: 'manifest_link', sites: [5], rawRef: 'src/billing.js' },
        { source: 'db/invoices.sql', target: 'src/billing.js', relation: 'schema_link', sites: [1], rawRef: 'invoices' },
        { source: 'public/invoice.css', target: 'src/billing.js', relation: 'asset_link', sites: [1], rawRef: 'invoice.css' },
        { source: 'docs/billing.md', target: 'src/billing.js', relation: 'doc_link', sites: [8], rawRef: '--tax-mode' },
    ];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const nodesByPath = new Map();
    for (const n of nodes) {
        const list = nodesByPath.get(n.path) ?? [];
        list.push(n);
        nodesByPath.set(n.path, list);
    }
    const inEdges = new Map();
    const outEdges = new Map();
    for (const e of edges) {
        const inList = inEdges.get(e.target) ?? [];
        inList.push(e);
        inEdges.set(e.target, inList);
        const outList = outEdges.get(e.source) ?? [];
        outList.push(e);
        outEdges.set(e.source, outList);
    }
    return {
        nodes,
        edges,
        _byId: byId,
        _nodesByPath: nodesByPath,
        _inEdges: inEdges,
        _outEdges: outEdges,
    };
}

describe('Phase 3: Turn-0 coupled footer & tiered artifact priority', () => {
    it('enforces workflow > manifest > schema > asset priority, 2-hop barrel links, tiered doc_link, and <= 220 B cap', () => {
        const graph = makeSyntheticArtifactGraph();

        // 1. All 4 runtime links + doc_link: priority keeps workflow > manifest > schema (cap 3)
        const all = collectCoupledArtifacts(graph, ['src/billing.js'], ['src/billing.js::computeInvoiceTotal'], {
            contextText: 'fix rounding bug in billing',
        });
        assert.deepEqual(
            all.map((x) => `${x.path}:${x.label}`),
            ['.github/workflows/ci.yml:workflow', 'package.json:manifest', 'db/invoices.sql:schema'],
        );
        const footer = formatCoupledFooter(all);
        assert.ok(footer && /^coupled(?:\s*\([^)]+\))?:\s/.test(footer), `Expected coupled footer, got: ${footer}`);
        assert.ok(Buffer.byteLength(footer, 'utf8') <= 220, `Footer exceeded 220 B: ${Buffer.byteLength(footer, 'utf8')}`);
        assert.match(footer, /\.github\/workflows\/ci\.yml(?::L\d+)? \(workflow\)/);
        assert.match(footer, /package\.json(?::L\d+)? \(manifest\)/);

        // 2. Two runtime links + doc_link: doc_link suppressed when prompt doesn't mention rawRef/flag
        const twoRuntimeGraph = {
            ...graph,
            edges: graph.edges.filter((e) => e.relation !== 'schema_link' && e.relation !== 'asset_link'),
            _inEdges: null,
            _outEdges: null,
        };
        const noDoc = collectCoupledArtifacts(twoRuntimeGraph, ['src/billing.js'], [], {
            contextText: 'adjust rounding precision',
        });
        assert.deepEqual(noDoc.map((x) => x.path), ['.github/workflows/ci.yml', 'package.json']);

        // 3. Two runtime links + doc_link: doc_link included when prompt mentions linked CLI flag `--tax-mode`
        const withDocFlag = collectCoupledArtifacts(twoRuntimeGraph, ['src/billing.js'], [], {
            contextText: 'update --tax-mode handling',
        });
        assert.deepEqual(withDocFlag.map((x) => x.path), ['.github/workflows/ci.yml', 'package.json', 'docs/billing.md']);

        // 4. < 2 runtime links (only 1 runtime link): doc_link included automatically
        const oneRuntimeGraph = {
            ...graph,
            edges: graph.edges.filter((e) => e.relation === 'manifest_link' || e.relation === 'doc_link'),
            _inEdges: null,
            _outEdges: null,
        };
        const withDocAuto = collectCoupledArtifacts(oneRuntimeGraph, ['src/billing.js'], [], {
            contextText: 'refactor internal helper',
        });
        assert.deepEqual(withDocAuto.map((x) => x.path), ['package.json', 'docs/billing.md']);

        // 5. computeCoEditPointers includes 1-hop reexports (barrel) and schema_link within cap
        const coEdits = computeCoEditPointers(null, graph, [
            { pointer: 'src/billing.js:L1-L10', title: 'computeInvoiceTotal · function' },
        ]);
        assert.ok(coEdits.some((p) => p.includes('src/index.js') && p.includes('barrel')), `Expected barrel in coEdits: ${coEdits}`);
        assert.ok(coEdits.some((p) => p.includes('db/invoices.sql') && p.includes('schema')), `Expected schema in coEdits: ${coEdits}`);
        assert.ok(coEdits.length <= 4);

        // 6. formatRetrieval emits coupled: footer (<= 220 B) on active retrieval
        const rendered = formatRetrieval({
            query: 'computeInvoiceTotal',
            confidenceTier: 'high',
            coverage: 0.9,
            coverageStrong: 0.8,
            isEditPrompt: false,
            hits: [{
                title: 'computeInvoiceTotal · function',
                pointer: 'src/billing.js:L1-L10',
                code: '1: export function computeInvoiceTotal(x) { return x; }',
            }],
            coupledArtifacts: all,
        }, 4, { geminiProfile: true });
        const coupledLine = rendered.split('\n').find((l) => /^coupled(?:\s*\([^)]+\))?:\s/.test(l));
        assert.ok(coupledLine, `Expected coupled: footer in Turn-0 output:\n${rendered}`);
        assert.ok(Buffer.byteLength(coupledLine, 'utf8') <= 220);
    });

    it('emits coupled: on active Turn-0 and keeps NC prompts strictly 0 B', async () => {
        const repo = makeTempDir('plexer-turn0-coupled-');
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
            writeFileSync(join(repo, 'src', 'billing.js'), 'export function computeInvoiceTotal(amount, taxRate) {\n  return Math.round(amount * (1 + taxRate) * 100) / 100;\n}\n');
            writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'demo', main: 'src/billing.js', scripts: { test: 'node src/billing.js' } }, null, 2));
            writeFileSync(join(repo, '.github', 'workflows', 'ci.yml'), 'name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node src/billing.js\n');
            writeFileSync(join(repo, 'README.md'), '# Demo\nSee src/billing.js\n');
            await buildGraph(repo);

            // Active Turn-0 query -> emits coupled: footer + concise TERSE_DIRECTIVE (<= 200 B)
            assert.ok(Buffer.byteLength(TERSE_DIRECTIVE, 'utf8') <= 200);
            const activeStore = new Map();
            const activeOut = JSON.parse(await handleAgyPreInvocation({
                conversationId: 'active-coupled',
                workspacePaths: [repo],
                prompt: 'Update `computeInvoiceTotal` in `src/billing.js` to round tax amounts up.',
            }, { captureStdout: true, sessionStore: activeStore }));
            const activeMsg = activeOut.injectSteps?.[0]?.systemMessage?.systemMessage || '';
            assert.ok(activeMsg.includes('computeInvoiceTotal'), 'Expected symbol context in active Turn-0');
            const coupledLine = activeMsg.split('\n').find((l) => /^coupled(?:\s*\([^)]+\))?:\s/.test(l));
            assert.ok(coupledLine, `Expected coupled: line in active Turn-0:\n${activeMsg}`);
            assert.ok(Buffer.byteLength(coupledLine, 'utf8') <= 220);
            assert.match(coupledLine, /\.github\/workflows\/ci\.yml(?::L\d+)? \(workflow\)/, `Expected workflow link in ${coupledLine}`);

            // NC conceptual prompt -> strictly 0 B (`{}`)
            const ncStore = new Map();
            const ncOut = JSON.parse(await handleAgyPreInvocation({
                conversationId: 'nc-conceptual',
                workspacePaths: [repo],
                prompt: 'What is the difference between a mutex and a semaphore?',
            }, { captureStdout: true, sessionStore: ncStore }));
            assert.deepEqual(ncOut, {}, 'NC prompt must stay strictly 0 B');

            // NC trivial doc edit -> strictly 0 B (`{}`)
            const docStore = new Map();
            const docOut = JSON.parse(await handleAgyPreInvocation({
                conversationId: 'nc-doc-typo',
                workspacePaths: [repo],
                prompt: 'Fix a typo in README.md',
            }, { captureStdout: true, sessionStore: docStore }));
            assert.deepEqual(docOut, {}, 'Trivial doc edit must stay strictly 0 B');
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});

describe('Phase 3: PostToolUse decoupled cross-artifact drift nudge', () => {
    it('fires <= 180 B nudge on body edits to Turn-0 files across AGY, Claude, Cursor, and shell edits, and suppresses repeats/seen/edited', async () => {
        const repo = makeTempDir('plexer-posttool-drift-');
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            mkdirSync(join(repo, 'db'), { recursive: true });
            mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
            writeFileSync(join(repo, 'src', 'billing.js'), 'export function computeInvoiceTotal(amount) {\n  const label = "v2";\n  return amount;\n}\n');
            writeFileSync(join(repo, 'db', 'invoices.sql'), 'CREATE TABLE invoices (id INT);\n');
            await buildGraph(repo);

            const syntheticGraph = makeSyntheticArtifactGraph();
            const getGraph = () => syntheticGraph;

            // 1. AGY PostToolUse: file WAS in Turn-0 AND edit does NOT touch signature -> still fires drift nudge!
            const agyStore = new Map();
            agyStore.set('agy-drift', {
                injectedPointers: ['src/billing.js:L1-L20'],
                editTargetFiles: ['src/billing.js'],
                seenSpans: { 'src/billing.js': [[1, 20]] },
                orientedDirs: [resolve(repo)],
            });
            handleAgyPostTool({
                conversationId: 'agy-drift',
                workspacePaths: [repo],
                toolCall: {
                    name: 'edit_file',
                    args: {
                        Path: join(repo, 'src', 'billing.js'),
                        Target: 'const label = "v1";',
                        Replacement: 'const label = "v2";',
                    },
                },
            }, { captureStdout: true, sessionStore: agyStore, getGraph });
            const agyState = agyStore.get('agy-drift');
            assert.ok(agyState.pendingAdvisory, 'Post-edit symbol impact + drift nudge must stage in pendingAdvisory');
            assert.ok(Buffer.byteLength(agyState.pendingAdvisory, 'utf8') <= 600, `Post-edit advisory exceeded 600 B: ${agyState.pendingAdvisory}`);
            assert.ok(agyState.pendingAdvisory.includes('post-edit impact for src/billing.js'));
            assert.match(agyState.pendingAdvisory, /\.github\/workflows\/ci\.yml(?::L\d+)? \(workflow\)/);

            // Repeat edit on same file in same session -> suppressed (once per edited file per session)
            agyState.pendingAdvisory = null;
            handleAgyPostTool({
                conversationId: 'agy-drift',
                workspacePaths: [repo],
                toolCall: {
                    name: 'edit_file',
                    args: {
                        Path: join(repo, 'src', 'billing.js'),
                        Target: 'const label = "v2";',
                        Replacement: 'const label = "v3";',
                    },
                },
            }, { captureStdout: true, sessionStore: agyStore, getGraph });
            assert.equal(agyState.pendingAdvisory, null, 'Second edit to same file must not repeat drift nudge');

            // 2. Editing schema file (db/invoices.sql) surfaces its linked handler via outgoing schema_link
            const schemaState = { seenSpans: {} };
            const schemaNudge = buildPostEditGuardAdvisory(repo, join(repo, 'db/invoices.sql'), 'db/invoices.sql', schemaState, null, { getGraph }).advisory;
            assert.ok(schemaNudge && schemaNudge.includes('src/billing.js (schema)'), `Expected handler for schema edit: ${schemaNudge}`);
            assert.ok(Buffer.byteLength(schemaNudge, 'utf8') <= 180);

            // 3. Suppression when every coupled file was already edited this session
            const seenState = {
                seenSpans: {},
                workingSet: { editedFiles: ['.github/workflows/ci.yml', 'package.json', 'db/invoices.sql', 'public/invoice.css', 'docs/billing.md'], symbols: [] },
            };
            assert.equal(buildPostEditGuardAdvisory(repo, join(repo, 'src/billing.js'), 'src/billing.js', seenState, null, { getGraph }).advisory, null);

            // 4. Claude PostToolUse emits drift nudge directly in hookSpecificOutput.additionalContext
            const claudeStore = new Map();
            claudeStore.set('claude-drift', {
                injectedPointers: ['src/billing.js:L1-L20'],
                editTargetFiles: ['src/billing.js'],
                orientedDirs: [resolve(repo)],
                seenSpans: {},
            });
            const claudeRaw = handleHostPostTool('claude', {
                session_id: 'claude-drift',
                cwd: repo,
                tool_name: 'Edit',
                tool_input: {
                    file_path: join(repo, 'src', 'billing.js'),
                    old_string: 'const label = "v1";',
                    new_string: 'const label = "v2";',
                },
            }, { captureStdout: true, sessionStore: claudeStore, getGraph });
            const claudeCtx = JSON.parse(claudeRaw).hookSpecificOutput?.additionalContext || '';
            assert.ok(/(?:post-edit impact|verify coupled|check coupled|drift check)/i.test(claudeCtx) && /\.github\/workflows\/ci\.yml(?::L\d+)? \(workflow\)/.test(claudeCtx), `Expected Claude post-edit drift nudge: ${claudeCtx}`);
            assert.ok(Buffer.byteLength(claudeCtx, 'utf8') <= 600);

            // 5. Cursor PostToolUse stages drift nudge in pendingAdvisory
            const cursorStore = new Map();
            handleHostPostTool('cursor', {
                trace_id: 'cursor-drift',
                cwd: repo,
                file_path: join(repo, 'src', 'billing.js'),
            }, { captureStdout: true, sessionStore: cursorStore, getGraph });
            assert.match(cursorStore.get('cursor-drift')?.pendingAdvisory ?? '', /\.github\/workflows\/ci\.yml(?::L\d+)? \(workflow\)/);

            // 6. Shell-edit PostToolUse (`echo ... >> src/billing.js`) invalidates spans & emits drift nudge
            const shellStore = new Map();
            shellStore.set('shell-drift', {
                seenSpans: { 'src/billing.js': [[1, 20]] },
            });
            const shellRaw = handleHostPostTool('claude', {
                session_id: 'shell-drift',
                cwd: repo,
                tool_name: 'Bash',
                tool_input: { command: 'echo "// note" >> src/billing.js' },
            }, { captureStdout: true, sessionStore: shellStore, getGraph });
            const shellCtx = JSON.parse(shellRaw).hookSpecificOutput?.additionalContext || '';
            assert.match(shellCtx, /\.github\/workflows\/ci\.yml(?::L\d+)? \(workflow\)/, `Expected shell-edit drift nudge: ${shellCtx}`);
            assert.equal(shellStore.get('shell-drift')?.seenSpans?.['src/billing.js'], undefined, 'Shell redirect must invalidate seenSpans');
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});

describe('H9, L3 & Phase 3: MCP tools & workspace federation', () => {
    it('exports unified tool names, supports trace_calls links (1-hop & 2-hop), edit missing-body guard, all-failed batch isError, workspace dossier/freshness & multi-child fold', async () => {
        // L3: single source of truth
        assert.deepEqual(PLEXER_CODE_MODE_TOOL_NAMES, ['plexer_batch', 'plexer_edit']);
        assert.equal(isPlexerMcpTool('plexer_batch'), true);
        assert.equal(isPlexerMcpTool('plexer_find_code'), true);
        assert.equal(isPlexerMcpTool('nonexistent_tool'), false);
        assert.equal(WORKSPACE_BATCH_OP_TO_TOOL.dossier, 'plexer_dossier');
        assert.equal(WORKSPACE_BATCH_OP_TO_TOOL.freshness, 'plexer_check_freshness');

        // Single-repo MCP checks
        const repo = makeTempDir('plexer-mcp-v34-');
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
            writeFileSync(join(repo, 'src', 'core.js'), 'export function computeTax(v) {\n  return v * 0.1;\n}\n');
            writeFileSync(join(repo, 'src', 'index.js'), 'export { computeTax } from "./core.js";\n');
            writeFileSync(join(repo, '.github', 'workflows', 'release.yml'), 'name: Release\njobs:\n  run:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node src/index.js\n');
            await buildGraph(repo);

            // Phase 3: plexer_trace_calls defaults links=true for direction=in and surfaces 2-hop barrel -> workflow link
            const traceDefault = await callTool(repo, 'plexer_trace_calls', { symbol: 'computeTax' });
            assert.equal(traceDefault.isError, false);
            assert.ok(traceDefault.text.includes('.github/workflows/release.yml'), `Expected 2-hop workflow link in trace_calls:\n${traceDefault.text}`);

            // links: false suppresses artifact links
            const traceNoLinks = await callTool(repo, 'plexer_trace_calls', { symbol: 'computeTax', links: false });
            assert.equal(traceNoLinks.isError, false);
            assert.ok(!traceNoLinks.text.includes('referenced by docs/configs:'), `links:false must suppress links:\n${traceNoLinks.text}`);

            // H9: singleEdit patch without body fails unless delete: true
            const missingBody = await callTool(repo, 'plexer_edit', { action: 'patch', target: 'src/core.js:computeTax' });
            assert.equal(missingBody.isError, true, 'patch without body must return isError: true');
            assert.match(missingBody.text, /requires string `body`/);
            assert.ok(readFileSync(join(repo, 'src', 'core.js'), 'utf8').includes('computeTax'), 'File must not be wiped');

            const explicitDelete = await callTool(repo, 'plexer_edit', {
                action: 'patch',
                target: 'src/core.js:computeTax',
                delete: true,
                dry_run: true,
            });
            assert.equal(explicitDelete.isError, false, `Explicit delete:true dry_run should succeed: ${explicitDelete.text}`);

            // H9: singleBatch returns isError: true when ALL ops fail
            const allFailedBatch = await callTool(repo, 'plexer_batch', {
                ops: [
                    { op: 'nonexistent_op' },
                    { op: 'callers', symbol: 'definitelyDoesNotExistSymbol123' },
                ],
            });
            assert.equal(allFailedBatch.isError, true, 'All-failed singleBatch must return isError: true');

            // Mixed batch (1 ok, 1 fail) -> isError: false
            const mixedBatch = await callTool(repo, 'plexer_batch', {
                ops: [
                    { op: 'nonexistent_op' },
                    { op: 'freshness' },
                ],
            });
            assert.equal(mixedBatch.isError, false);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }

        // Workspace-federated MCP checks (dossier, freshness, all-failed batch, multi-child folded read + longest-prefix sort)
        const wsRoot = makeTempDir('plexer-ws-mcp-v34-');
        try {
            const childA = join(wsRoot, 'pkg');
            const childNested = join(wsRoot, 'pkg', 'sub');
            const childB = join(wsRoot, 'lib');
            for (const dir of [childA, childNested, childB]) {
                mkdirSync(join(dir, '.git'), { recursive: true });
                mkdirSync(join(dir, 'src'), { recursive: true });
            }
            writeFileSync(join(childA, 'package.json'), JSON.stringify({ name: 'pkg', scripts: { test: 'node --test' } }));
            writeFileSync(join(childA, 'src', 'a.js'), 'export function alphaFn() {\n  return 1;\n}\nexport function otherA() {\n  return 2;\n}\n');
            writeFileSync(join(childNested, 'src', 'n.js'), 'export function nestedFn() {\n  return 3;\n}\n');
            writeFileSync(join(childB, 'src', 'b.js'), 'export function betaFn() {\n  return 4;\n}\nexport function otherB() {\n  return 5;\n}\n');
            await splitWorkspace(wsRoot, undefined, (childDir) => buildGraph(childDir));

            // Workspace batch with dossier & freshness
            const wsBatchOk = await callTool(wsRoot, 'plexer_batch', {
                ops: [{ op: 'dossier' }, { op: 'freshness' }],
            });
            assert.equal(wsBatchOk.isError, false, wsBatchOk.text);
            assert.ok(wsBatchOk.text.includes('pkg/'), `Expected workspace dossier output:\n${wsBatchOk.text}`);

            // Workspace batch where ALL ops fail -> isError: true
            const wsBatchFail = await callTool(wsRoot, 'plexer_batch', {
                ops: [{ op: 'invalid_ws_op' }],
            });
            assert.equal(wsBatchFail.isError, true, 'All-failed workspaceBatch must return isError: true');

            // Cross-child folded read (pkg/src/a.js:alphaFn + lib/src/b.js:betaFn)
            const wsFold = await callTool(wsRoot, 'plexer_read', {
                spans: ['pkg/src/a.js:alphaFn', 'lib/src/b.js:betaFn'],
                fold: true,
            });
            assert.equal(wsFold.isError, false, wsFold.text);
            assert.ok(wsFold.text.includes('alphaFn') && wsFold.text.includes('betaFn'), `Expected both folded children:\n${wsFold.text}`);
        } finally {
            rmSync(wsRoot, { recursive: true, force: true });
        }
    });
});

describe('Phase 4 & H2/H4/H8: Numbered prompt inlining, hook-runner, H2 sync refresh, H8 parity, shell globs', () => {
    it('lists every function a numbered prompt names and inlines at least three on Turn-0', async () => {
        const repo = makeTempDir('plexer-multiquery-v34-');
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(join(repo, 'src', 'alpha.js'), 'export function parseAlphaHeader(raw) {\n  return raw.trim().toLowerCase();\n}\n');
            writeFileSync(join(repo, 'src', 'beta.js'), 'export function validateBetaChecksum(buf) {\n  return buf.length > 0;\n}\n');
            writeFileSync(join(repo, 'src', 'gamma.js'), 'export function serializeGammaPayload(obj) {\n  return JSON.stringify(obj);\n}\n');
            writeFileSync(join(repo, 'src', 'delta.js'), 'export function dispatchDeltaEvent(ev) {\n  return Boolean(ev?.type);\n}\n');
            await buildGraph(repo);

            const prompt = [
                'Explain how all 4 pipeline stages work:',
                '1. `parseAlphaHeader` in `src/alpha.js` normalizes incoming headers',
                '2. `validateBetaChecksum` in `src/beta.js` checks payload integrity',
                '3. `serializeGammaPayload` in `src/gamma.js` encodes JSON payloads',
                '4. `dispatchDeltaEvent` in `src/delta.js` routes events',
            ].join('\n');

            const res = searchPromptContext(repo, prompt, { geminiProfile: true });
            assert.ok(res && Array.isArray(res.hits), 'Expected a search result');
            for (const name of ['parseAlphaHeader', 'validateBetaChecksum', 'serializeGammaPayload', 'dispatchDeltaEvent']) {
                assert.ok(res.hits.some((h) => h.title.startsWith(`${name} · `)), `Expected ${name} in ${JSON.stringify(res.hits.map((h) => h.title))}`);
            }
            const inlinedHits = res.hits.filter((h) => Boolean(h.code));
            assert.ok(inlinedHits.length >= 3, `Expected >=3 named functions inlined, got ${inlinedHits.length}: ${JSON.stringify(res.hits.map((h) => ({ p: h.pointer, hasCode: Boolean(h.code) })))}`);

            const rendered = formatRetrieval(res, 4, { geminiProfile: true });
            const fenceCount = (rendered.match(/^```$/gm) ?? []).length / 2;
            assert.ok(fenceCount >= 3, `Expected >=3 code fences in Turn-0 output, got ${fenceCount}:\n${rendered}`);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('honors PLEXER_DISABLED=1, delegates > shell redirects & read_file PostToolUse, and falls back from broken agent-node in bin/plexer-hook-run.sh', { skip: process.platform === 'win32' && 'POSIX only' }, () => {


        // 1. PLEXER_DISABLED=1 exits 0 immediately with {} (or allow for agy-pre-tool)
        const dis1 = spawnSync('sh', [HOOK_RUNNER, '/nonexistent/script.cjs', 'agy-post-tool'], {
            input: '{}',
            encoding: 'utf8',
            env: { ...process.env, PLEXER_DISABLED: '1' },
        });
        assert.equal(dis1.status, 0);
        assert.equal(dis1.stdout.trim(), '{}');

        const dis2 = spawnSync('sh', [HOOK_RUNNER, '/nonexistent/script.cjs', 'agy-pre-tool'], {
            input: '{}',
            encoding: 'utf8',
            env: { ...process.env, PLEXER_DISABLED: '1' },
        });
        assert.equal(dis2.status, 0);
        assert.deepEqual(JSON.parse(dis2.stdout), { decision: 'allow' });

        // 2. PostToolUse for `echo x > src/a.js` and `read_file` must DELEGATE (not bypass as noop)
        const tmp = makeTempDir('plexer-hook-sh-v34-');
        try {
            const markerScript = join(tmp, 'marker.cjs');
            writeFileSync(markerScript, 'process.stdout.write(JSON.stringify({ delegated: true }) + "\\n");\n');
            const envNoDaemon = { ...process.env, PLEXER_NO_DAEMON: '1' };
            delete envNoDaemon.PLEXER_DISABLED;
            delete envNoDaemon.PLEXER_DISABLE_HOOKS;

            const redirRes = spawnSync('sh', [HOOK_RUNNER, markerScript, 'agy-post-tool'], {
                input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'echo x > src/a.js' } } }),
                encoding: 'utf8',
                env: envNoDaemon,
            });
            assert.equal(redirRes.status, 0);
            assert.deepEqual(JSON.parse(redirRes.stdout), { delegated: true }, 'Shell > redirect PostToolUse must delegate');

            const readRes = spawnSync('sh', [HOOK_RUNNER, markerScript, 'agy-post-tool'], {
                input: JSON.stringify({ toolCall: { name: 'read_file', args: { Path: '/tmp/a.js', StartLine: 1, EndLine: 20 } } }),
                encoding: 'utf8',
                env: envNoDaemon,
            });
            assert.equal(readRes.status, 0);
            assert.deepEqual(JSON.parse(readRes.stdout), { delegated: true }, 'read_file PostToolUse must delegate so seenSpans/mid-loop work');

            // 3. Broken agent-node (exit 127) falls back cleanly to system node
            const fakeXdg = join(tmp, 'xdg');
            const brokenAgentNodeDir = join(fakeXdg, 'agent-node', 'current', 'bin');
            mkdirSync(brokenAgentNodeDir, { recursive: true });
            const brokenNode = join(brokenAgentNodeDir, 'node');
            writeFileSync(brokenNode, '#!/bin/sh\nexit 127\n');
            chmodSync(brokenNode, 0o755);

            const envBrokenAgentNode = {
                ...envNoDaemon,
                XDG_DATA_HOME: fakeXdg,
                PATH: `${dirname(process.execPath)}:${process.env.PATH || '/usr/bin:/bin'}`,
            };
            delete envBrokenAgentNode.AGENT_HOOK_NODE;

            const fallbackRes = spawnSync('sh', [HOOK_RUNNER, markerScript, 'agy-post-tool'], {
                input: JSON.stringify({ toolCall: { name: 'edit_file', args: { Path: '/tmp/a.js' } } }),
                encoding: 'utf8',
                env: envBrokenAgentNode,
            });
            assert.equal(fallbackRes.status, 0, fallbackRes.stderr);
            assert.deepEqual(JSON.parse(fallbackRes.stdout), { delegated: true }, 'Broken agent-node (rc=127) must fall back to system node');
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('synchronously refreshes when prompt names a drifted file (H2), gates mid-turn working-set anchor (H8), wires Codex PreCompact/ExitPlanMode, portable Claude settings-merge, --glob rewrite, and compact rules/AGENTS.md', async () => {
        // H8: Codex hooks include PreCompact & ExitPlanMode
        const fakeHome = makeTempDir('plexer-codex-v34-');
        try {
            mkdirSync(join(fakeHome, '.codex'), { recursive: true });
            installCodexHooks(fakeHome);
            const codexHooks = JSON.parse(readFileSync(join(fakeHome, '.codex', 'hooks.json'), 'utf8')).hooks;
            assert.ok(Array.isArray(codexHooks.PreCompact) && codexHooks.PreCompact.length > 0, 'Codex must register PreCompact');
            assert.ok(codexHooks.PostToolUse.some((e) => String(e.matcher).includes('ExitPlanMode')), 'Codex PostToolUse must include ExitPlanMode');
        } finally {
            rmSync(fakeHome, { recursive: true, force: true });
        }

        // H8: Claude settings-merge emits portable command (no machine-local REPO_ROOT path)
        const claudeCmd = mergePlexerHooks({}).merged.hooks.PreToolUse[0].hooks[0].command;
        assert.ok(claudeCmd.includes('plexer-hook-run.sh') && claudeCmd.includes('plexer-hooks.cjs'));
        assert.equal(claudeCmd.includes(REPO_ROOT), false, `settings-merge must not embed machine-local absolute path: ${claudeCmd}`);

        // Phase 4: rules/AGENTS.md references canonical verbs and stays compact
        const agentsMd = readFileSync(join(REPO_ROOT, 'rules', 'AGENTS.md'), 'utf8');
        assert.ok(agentsMd.includes('plexer grep') && agentsMd.includes('plexer blast --diff') && agentsMd.includes('plexer rename'));
        assert.ok(Buffer.byteLength(agentsMd, 'utf8') <= 1000);

        // H2 + H8 + shell-rewrite --glob on a real temp repo
        const repo = makeTempDir('plexer-h2-h8-v34-');
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            writeFileSync(join(repo, 'src', 'target.js'), 'export function targetFn() {\n  return 1;\n}\n');
            await buildGraph(repo);

            // H2: Edit src/target.js to shift line numbers, and simulate >3 drifted files so only named-file sync path refreshes
            writeFileSync(join(repo, 'src', 'target.js'), '// line1\n// line2\n// line3\n// line4\n// line5\nexport function targetFn() {\n  return 2;\n}\n');
            let bgScheduled = false;
            await refreshWorkspaceDirs([repo], {
                prompt: 'Inspect `targetFn` in `src/target.js`',
                probeDrift: () => ({ changed: ['src/target.js', 'a.js', 'b.js', 'c.js', 'd.js'], added: [], removed: [] }),
                scheduleRefresh: () => { bgScheduled = true; },
            });
            assert.equal(bgScheduled, false, 'Named drifted file must refresh inline rather than deferring to bg');
            const refreshedGraph = loadGraphCached(contextDirFor(repo));
            const targetNode = refreshedGraph.nodes.find((n) => n.name === 'targetFn');
            assert.equal(targetNode?.span, 'L6-L8', `Expected synchronously refreshed span L6-L8, got ${targetNode?.span}`);

            // H8: Mid-turn compaction working-set anchor fires even when !isNewPrompt and postCompactAnchorFiles is empty
            const store = new Map();
            store.set('mid-compact', {
                lastProcessedPrompt: 'fix targetFn',
                lastUserPrompt: 'fix targetFn',
                orientedDirs: [resolve(repo)],
                postCompactAnchorFiles: [],
                postCompactWorkingSetReady: true,
                workingSet: { editedFiles: ['src/target.js'], symbols: ['targetFn'], lastCheck: { cmd: 'npm test', exitCode: 0 } },
            });
            const compactOut = JSON.parse(await handleAgyPreInvocation({
                conversationId: 'mid-compact',
                workspacePaths: [repo],
                prompt: 'fix targetFn',
            }, { captureStdout: true, sessionStore: store }));
            const compactMsg = compactOut.injectSteps?.[0]?.systemMessage?.systemMessage || '';
            assert.ok(compactMsg.includes('[plexer working-set]') && compactMsg.includes('src/target.js'), `Expected mid-turn working-set anchor:\n${compactMsg}`);

            // Phase 4: shell-rewrite --glob / -g handling
            const globDirRewrite = rewriteShellExplorationCommand("rg --glob 'src/**' targetFn", { repoRoot: repo });
            assert.match(String(globDirRewrite), /\bplexer(?:\.js)? grep targetFn --in src\b/);
            const globExtRewrite = rewriteShellExplorationCommand("rg -g '*.js' targetFn src", { repoRoot: repo });
            assert.match(String(globExtRewrite), /\bplexer(?:\.js)? grep targetFn --in src\b/);
            assert.equal(rewriteShellExplorationCommand("rg -g '!*.test.js' targetFn src", { repoRoot: repo }), null);
            assert.equal(shouldAutoCompressCommand("rg -g '!*.test.js' targetFn src"), false, 'Skipped rg glob must not fall through to plexer exec');
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
