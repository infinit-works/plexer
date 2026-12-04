import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildGraph } from '../src/graph/build.js';
import { agySessionPath, readAgySession, writeAgySession } from '../src/agy/session.js';
import { handleAgyPreTool } from '../src/hosts/engine/dispatcher.js';
import { handleAgyPostTool } from '../src/hosts/engine/post-tool.js';
import { handleAgyPreInvocation, handleAgySessionStart } from '../src/hosts/engine/turn0.js';
import { isFastGeminiModelProfile } from '../src/hosts/engine/prompt/budget.js';
import { cleanPromptBoilerplate, isBroadMultiFileAuditPrompt } from '../src/hosts/engine/prompt/intent.js';
import { callTool } from '../src/mcp/tools.js';

const AGY_PRETOOL_ALLOWED_KEYS = new Set(['decision', 'reason', 'permissionOverrides', 'overwrite']);

describe('Antigravity + Gemini 4 First-Class Cost & Protojson Contracts (v3)', () => {
    it('classifies Gemini 4 Hydrogen High/XHigh/Orchestrator as full reasoning (not Flash/Lite)', () => {
        assert.equal(isFastGeminiModelProfile({ modelName: 'gemini-4-hydrogen-high' }), false);
        assert.equal(isFastGeminiModelProfile({ modelName: 'gemini-4-hydrogen-xhigh' }), false);
        assert.equal(isFastGeminiModelProfile({ modelName: 'gemini-4-hydrogen-orchestrator' }), false);
        assert.equal(isFastGeminiModelProfile({ modelName: 'Gemini 4 Hydrogen (High)' }), false);
        assert.equal(isFastGeminiModelProfile({ modelName: 'gemini-4-hydrogen', effort: 'high' }), false);
        assert.equal(isFastGeminiModelProfile({ modelName: 'gemini-4-hydrogen-medium' }), true);
        assert.equal(isFastGeminiModelProfile({ modelName: 'gemini-4-hydrogen-low' }), true);
        assert.equal(isFastGeminiModelProfile({ modelName: 'gemini-3.8-flash' }), true);
        assert.equal(isFastGeminiModelProfile({ modelName: 'gemini-3.5-flash-lite' }), true);
    });

    it('contains zero benchmark-fitted prompt translations in cleanPromptBoilerplate and detects broad multi-file audits', () => {
        assert.equal(cleanPromptBoilerplate('Inspect 0-byte wire validation and low-level cache checks'), 'Inspect 0-byte wire validation and low-level cache checks');
        assert.equal(isBroadMultiFileAuditPrompt('Read-only audit of assigned paths: src/a.js, src/b.js, src/c.js, src/d.js'), true);
        assert.equal(isBroadMultiFileAuditPrompt('Fix token validation bug in src/auth.js'), false);
    });

    it('strictly enforces Antigravity PreToolUse protojson allowlist (never emits additionalContext) and routes advisories to PreInvocation', async () => {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-v3-contract-'));
        const sid = `v3-proto-${process.pid}-${Date.now()}`;
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const lines = ['export function computeInvoiceTotal(items) {'];
            for (let i = 0; i < 65; i++) lines.push(`  const row_${i} = items[${i}] ?? 0;`);
            lines.push('  return row_0;\n}\n');
            writeFileSync(join(repo, 'src', 'invoice.js'), lines.join('\n'));
            await buildGraph(repo, { force: true });

            // Trigger unconfirmed High-effort exploration gate -> previously emitted illegal additionalContext on PreToolUse
            const st = readAgySession(sid);
            st.isEditPrompt = true;
            st.editedInPrompt = false;
            st.editTargetFiles = ['src/invoice.js'];
            st.seenSpans = { 'src/invoice.js': [[1, 68]] };
            st.preEditToolTurns = 7;
            st.lastObservedModel = 'gemini-4-neon-high';
            writeAgySession(sid, st);

            const preRes = JSON.parse(handleAgyPreTool({
                conversationId: sid,
                workspacePaths: [repo],
                modelName: 'gemini-4-neon-high',
                toolCall: { name: 'grep_search', args: { Query: 'computeInvoiceTotal', SearchPath: repo } },
            }, { captureStdout: true }));

            for (const k of Object.keys(preRes)) {
                assert.ok(AGY_PRETOOL_ALLOWED_KEYS.has(k), `Illegal PreToolUse protojson key emitted: ${k}`);
            }
            assert.equal(preRes.additionalContext, undefined);
            assert.equal(preRes.decision, 'allow');
            assert.match(readAgySession(sid).pendingAdvisory || '', /Exploration budget reached/);
        } finally {
            rmSync(agySessionPath(sid), { force: true });
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it('guarantees App Turn-0 delivery (no metadata drop), verifies delivery via transcript before dup-read deny, deduplicates plan-handoff, and invalidates spans on PostToolUse git/shell mutations', async () => {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-v3-lifecycle-'));
        const appData = mkdtempSync(join(tmpdir(), 'plexer-v3-app-'));
        const sid = `v3-life-${process.pid}-${Date.now()}`;
        try {
            mkdirSync(join(repo, 'src'), { recursive: true });
            const fnLines = ['export function reconcileLedgerBalance(entries) {'];
            for (let i = 0; i < 55; i++) fnLines.push(`  const entry_${i} = entries[${i}] || 0;`);
            fnLines.push('  return entry_0;\n}\n');
            writeFileSync(join(repo, 'src', 'ledger.js'), fnLines.join('\n'));
            await buildGraph(repo, { force: true });

            // 1. SessionStart warms asynchronously and injects 0 B
            let scheduledWarm = null;
            const startOut = JSON.parse(await handleAgySessionStart({
                conversationId: sid,
                workspacePaths: [repo],
            }, { captureStdout: true, scheduleRefresh: (d) => { scheduledWarm = d; } }));
            assert.deepEqual(startOut, {});
            assert.equal(scheduledWarm, repo);

            // 2. App Turn-0 omits metadata by default and marks (complete · 58L file)
            const tPath = join(appData, 'antigravity', 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl');
            mkdirSync(join(tPath, '..'), { recursive: true });
            writeFileSync(tPath, JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Fix `reconcileLedgerBalance` in src/ledger.js' }) + '\n');
            const t0Res = JSON.parse(await handleAgyPreInvocation({
                conversationId: sid,
                workspacePaths: [repo],
                transcriptPath: tPath,
                modelName: 'gemini-4-neon-high',
                prompt: 'Fix `reconcileLedgerBalance` in src/ledger.js',
            }, { captureStdout: true }));
            assert.equal(t0Res.injectSteps?.[0]?.systemMessage?.metadata, undefined);
            assert.match(t0Res.injectSteps?.[0]?.systemMessage?.systemMessage || '', /\(complete · \d+L file\)/);
            assert.equal(readAgySession(sid).turn0Delivered, 'pending');

            // 3. Simulate host dropping Turn-0 (PLANNER_RESPONSE appears without SYSTEM_SDK [plexer]) -> PreToolUse MUST NOT falsely deny read_file!
            writeFileSync(
                tPath,
                JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Fix `reconcileLedgerBalance` in src/ledger.js' }) + '\n'
                + JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high' }) + '\n',
            );
            const safeRead = JSON.parse(handleAgyPreTool({
                conversationId: sid,
                workspacePaths: [repo],
                transcriptPath: tPath,
                modelName: 'gemini-4-neon-high',
                toolCall: { name: 'read_file', args: { Path: join(repo, 'src', 'ledger.js'), StartLine: 1, EndLine: 58 } },
            }, { captureStdout: true }));
            assert.equal(safeRead.decision, 'allow', 'Must NOT deny read_file when Turn-0 delivery was not confirmed in transcript');
            assert.equal(readAgySession(sid).turn0Delivered, false);

            // 4. Plan handoff deduplication: identical implementation_plan.md write must not re-stage after emission
            const planFile = join(appData, 'antigravity', 'brain', sid, 'implementation_plan.md');
            const planBody = '# Plan\n- Edit `src/ledger.js:L1-L58` (`reconcileLedgerBalance`)\n';
            writeFileSync(planFile, planBody);
            handleAgyPostTool({
                conversationId: sid,
                workspacePaths: [repo],
                artifactDirectoryPath: join(appData, 'antigravity', 'brain', sid),
                modelName: 'gemini-4-neon-high',
                toolCall: { name: 'exit_plan_mode', args: { plan: planBody } },
            }, { captureStdout: true });
            const ph1 = JSON.parse(await handleAgyPreInvocation({
                conversationId: sid,
                workspacePaths: [repo],
                modelName: 'gemini-4-hydrogen-high',
            }, { captureStdout: true }));
            assert.match(ph1.injectSteps?.[0]?.systemMessage?.systemMessage || '', /execution handoff/);
            // Routine artifact edit while in execute phase must NOT re-emit execution handoff
            handleAgyPostTool({
                conversationId: sid,
                workspacePaths: [repo],
                artifactDirectoryPath: join(appData, 'antigravity', 'brain', sid),
                modelName: 'gemini-4-hydrogen-high',
                toolCall: { name: 'write_file', args: { Path: planFile, Content: planBody, ArtifactMetadata: { RequestFeedback: true } } },
            }, { captureStdout: true });
            const ph2 = JSON.parse(await handleAgyPreInvocation({
                conversationId: sid,
                workspacePaths: [repo],
                modelName: 'gemini-4-hydrogen-high',
            }, { captureStdout: true }));
            assert.equal(ph2.injectSteps, undefined);

            // 5. PostToolUse shell git checkout invalidates seenSpans
            const beforeGit = readAgySession(sid);
            beforeGit.seenSpans = { 'src/ledger.js': [[1, 58]] };
            writeAgySession(sid, beforeGit);
            handleAgyPostTool({
                conversationId: sid,
                workspacePaths: [repo],
                toolCall: { name: 'run_command', args: { CommandLine: 'git checkout -- src/ledger.js' } },
            }, { captureStdout: true });
            assert.equal(readAgySession(sid).seenSpans['src/ledger.js'], undefined);

            // 6. MCP plexer_read(full:true) & plexer_health respect byte caps
            const bigLines = Array.from({ length: 1200 }, (_, i) => `export const bigItem_${i} = "${'x'.repeat(30)}";`);
            writeFileSync(join(repo, 'src', 'huge.js'), bigLines.join('\n') + '\n');
            await buildGraph(repo, { force: true });
            const mcpFull = await callTool(repo, 'plexer_read', { spans: ['src/huge.js'], full: true }, undefined, {});
            assert.ok(Buffer.byteLength(mcpFull.text, 'utf8') <= 24500, 'MCP full read must be byte-capped');
            const mcpHealth = await callTool(repo, 'plexer_health', { action: 'scan', format: 'text' }, undefined, {});
            assert.ok(Buffer.byteLength(mcpHealth.text, 'utf8') <= 16500, 'MCP health text must be byte-capped');
            const mcpHealthJson = await callTool(repo, 'plexer_health', { action: 'scan', format: 'json' }, undefined, {});
            assert.doesNotThrow(() => JSON.parse(mcpHealthJson.text), 'MCP health JSON must stay valid JSON');
        } finally {
            rmSync(agySessionPath(sid), { force: true });
            rmSync(appData, { recursive: true, force: true });
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
