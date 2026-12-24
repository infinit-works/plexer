import '../helpers/surface-helpers.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { extractExportedSymbols } from '../../src/blast/oracle/exports.js';
import { buildGraph } from '../../src/graph/build.js';
import { handleHostPostTool, handleHostStopHook } from '../../src/hooks/engine/post-tool.js';
import { classifyTurn0EmissionMode, detectPromptIntent, isBroadMultiFileAuditPrompt } from '../../src/hooks/prompt/intent.js';
import { relevantRetrieval } from '../../src/hooks/format.js';

const PKG_ROOT = resolve(import.meta.dirname, '..', '..');
const HOOK_RUNNER = join(PKG_ROOT, 'bin', 'plexer-hook-run.sh');

async function withTmpRepo(prefix, files, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        for (const [rel, content] of Object.entries(files)) {
            const full = join(dir, rel);
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, content, 'utf8');
        }
        return await fn(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe('v4.8 Cost, Wall-Time & Anti-Drift Optimizations', () => {
    it('treats JS/TS/Python empty-default params with immediate throw/raise guards as required', () => {
        const jsGuarded = extractExportedSymbols(`
export function computeTax(amount, opts = {}) {
    if (!opts || !opts.roundingMode) throw new Error('missing roundingMode');
    return amount;
}
export default function handleEntry(entry, { roundingMode } = {}) {
    if (!roundingMode) throw new Error('missing roundingMode');
    return entry;
}
export function safeOptional(amount, opts = { roundingMode: 'floor' }) {
    if (!opts.roundingMode) throw new Error('missing');
    return amount;
}
export function conditionalCheck(amount, opts = {}) {
    if (opts.mode && opts.mode !== 'fast') throw new Error('bad mode');
    return amount;
}
`, 'src/tax.js');

        assert.equal(jsGuarded.get('computeTax')?.minRequiredArgs, 2);
        assert.equal(jsGuarded.get('handleEntry')?.minRequiredArgs, 2);
        assert.equal(jsGuarded.get('default')?.minRequiredArgs, 2);
        assert.equal(jsGuarded.get('safeOptional')?.minRequiredArgs, 1, 'non-empty object default remains optional');
        assert.equal(jsGuarded.get('conditionalCheck')?.minRequiredArgs, 1, 'truthy-gated validation remains optional');

        const pyGuarded = extractExportedSymbols(`
def apply_tax(amount, opts=None):
    if not opts or not opts.get("rounding"):
        raise ValueError("missing rounding")
    return amount

def optional_tax(amount, currency="USD"):
    if not currency:
        raise ValueError("empty")
    return amount
`, 'src/tax.py');

        assert.equal(pyGuarded.get('apply_tax')?.minRequiredArgs, 2);
        assert.equal(pyGuarded.get('optional_tax')?.minRequiredArgs, 1);
    });

    it('surfaces concrete runtime drift inline on PostToolUse and blocks Stop for guarded-default dynamic_load breaks', async () => {
        await withTmpRepo('plexer-v48-drift-', {
            'src/plugins/tax_plugin.js': [
                'export function computeTax(amount) { return Math.round(amount * 0.08); }',
                'export default function handleEntry(entry) { return { tax: computeTax(entry.subtotal) }; }',
                '',
            ].join('\n'),
            'src/loader.js': [
                'import { readdirSync } from "node:fs";',
                'export async function runPlugins(entry) {',
                '    const out = [];',
                '    for (const f of readdirSync(new URL("./plugins", import.meta.url))) {',
                '        const mod = await import(new URL(`./plugins/${f}`, import.meta.url).href);',
                '        out.push(mod.default(entry));',
                '    }',
                '    return out;',
                '}',
                '',
            ].join('\n'),
        }, async (dir) => {
            await buildGraph(dir);
            const pluginPath = join(dir, 'src/plugins/tax_plugin.js');
            const before = [
                'export function computeTax(amount) { return Math.round(amount * 0.08); }',
                'export default function handleEntry(entry) { return { tax: computeTax(entry.subtotal) }; }',
            ].join('\n');
            const after = [
                'export function computeTax(amount, opts = {}) {',
                '    if (!opts?.roundingMode) throw new Error("missing roundingMode");',
                '    return Math.round(amount * 0.08);',
                '}',
                'export default function handleEntry(entry, opts = {}) {',
                '    if (!opts?.roundingMode) throw new Error("missing roundingMode");',
                '    return { tax: computeTax(entry.subtotal, opts) };',
                '}',
            ].join('\n');
            writeFileSync(pluginPath, `${after}\n`, 'utf8');
            const patch = `*** Begin Patch\n*** Update File: src/plugins/tax_plugin.js\n@@\n${before.split('\n').map((l) => `-${l}`).join('\n')}\n${after.split('\n').map((l) => `+${l}`).join('\n')}\n*** End Patch`;
            const store = new Map();
            const opts = { captureStdout: true, sessionStore: store, envFlags: { noDaemon: true } };
            const postRaw = handleHostPostTool('codex', {
                cwd: dir, session_id: 'v48-s1', turn_id: 't1', tool_name: 'apply_patch',
                tool_input: { input: patch },
            }, opts);
            const postCtx = JSON.parse(postRaw)?.hookSpecificOutput?.additionalContext || '';
            assert.match(postCtx, /src\/loader\.js \(dynamic_load\)/);
            assert.match(postCtx, /default@L6\(1\/2 args\)/);

            const stopRaw = handleHostStopHook({
                cwd: dir, session_id: 'v48-s1', turn_id: 't1', hook_event_name: 'Stop', stop_hook_active: false,
            }, opts);
            const stopObj = JSON.parse(stopRaw);
            assert.equal(stopObj.decision, 'block');
            assert.match(stopObj.reason, /src\/loader\.js/);
        });
    });

    it('detects read-only call sites/implementations, scoped audits vs explicit-path audits, and audit+resolve edits', () => {
        const o3Prompt = 'We plan to change the interface signature of `FetchRuleSegments`. Identify the interface definition, all concrete store implementations, and all non-test server call sites that would break. Do not edit any files.';
        const intentO3 = detectPromptIntent(o3Prompt);
        assert.equal(intentO3.editEnvelope, false);
        assert.equal(intentO3.wantsCallSites, true);

        const scopedAudit = 'Review Shard 1: Read-only audit of lease ownership, fencing validation, and worker RPC framing across the lease and transport subsystems.';
        assert.equal(isBroadMultiFileAuditPrompt(scopedAudit), false);

        const explicitTwoFileAudit = 'Perform a read-only audit of `src/tax_calc.js` and `src/currency_fmt.js` and summarize their rounding behavior. Do not edit any files.';
        assert.equal(isBroadMultiFileAuditPrompt(explicitTwoFileAudit), true);

        const assignedPathsAudit = 'Read-only audit of assigned paths: src/a.js, src/b.js, src/c.js, src/d.js';
        assert.equal(isBroadMultiFileAuditPrompt(assignedPathsAudit), true);

        const repoWideHealth = 'Audit codebase health across this repository and resolve all planted code-hygiene defects: remove unused imports and clean up dead helpers.';
        assert.equal(isBroadMultiFileAuditPrompt(repoWideHealth), true);
        assert.equal(classifyTurn0EmissionMode(repoWideHealth, { hits: [{ pointer: 'src/audit-sink.js:L1-L9' }] }, {}), 'suppress');

        const targetedInspectAndFix = 'Inspect `computeFeeSplit` in src/fee.js: remove unused imports and fix the rounding bug.';
        assert.equal(isBroadMultiFileAuditPrompt(targetedInspectAndFix), false);
        assert.equal(detectPromptIntent(targetedInspectAndFix).editEnvelope, true);

        const planAsk = {
            confidenceTier: 'exploratory', coverage: 0.62, coverageStrong: 0.18,
            hits: [
                { title: 'a · function', pointer: 'src/a.js:L1-L10', score: 0.9, code: '1: function a() {}', completeSpan: true },
                { title: 'b · function', pointer: 'src/b.js:L1-L10', score: 0.7, code: '1: function b() {}', completeSpan: true },
                { title: 'c · function', pointer: 'src/c.js:L1-L10', score: 0.6, code: '1: function c() {}', completeSpan: true },
            ],
        };
        assert.equal(classifyTurn0EmissionMode('/plan extend batching without editing files', planAsk, { planMode: true }), 'full');
        const rendered = relevantRetrieval(planAsk, {}, 4, { budgetTier: 'high', planMode: true, prompt: '/plan extend batching' });
        assert.match(rendered || '', /\[plexer\] plan targets/);
        assert.match(rendered || '', /function a\(\)/);
    });

    it('omits coupled doc spam and doc hits from exploratory candidate maps on code prompts', () => {
        const ask = {
            confidenceTier: 'exploratory', coverage: 0.25, coverageStrong: 0.19, isEditPrompt: true,
            hits: [
                { title: 'a · function', pointer: 'src/a.py:L1-L10', score: 0.5 },
                { title: 'b · function', pointer: 'src/b.py:L1-L10', score: 0.4 },
                { title: 'Guide · doc', pointer: 'docs/guide.md:L1-L20', score: 0.35 },
            ],
            coupledArtifacts: [{ path: 'docs/advanced.md', relation: 'doc_link', label: 'doc' }],
        };
        const out = relevantRetrieval(ask, {}, 4, { budgetTier: 'high', prompt: 'Clean up unused imports in the internal utility module' });
        assert.match(out || '', /\[plexer\] candidate map:/);
        assert.doesNotMatch(out || '', /docs\/guide\.md/);
        assert.doesNotMatch(out || '', /docs\/advanced\.md/);
    });

    it('accelerates global plexer-hooks.cjs through plexer-shim and preserves local-hook dedup', { skip: process.platform === 'win32' && 'POSIX only' }, () => {

        const tmp = mkdtempSync(join(tmpdir(), 'plexer-v48-shim-'));
        try {
            const fakeHome = join(tmp, 'home');
            const fakeRepo = join(tmp, 'repo');
            const globalShim = join(fakeHome, '.codex', 'hooks', 'plexer', 'plexer-hooks.cjs');
            mkdirSync(dirname(globalShim), { recursive: true });
            mkdirSync(join(fakeRepo, '.codex'), { recursive: true });
            writeFileSync(globalShim, 'process.stdout.write("{\\"fromNode\\":true}\\n");\n', 'utf8');
            writeFileSync(join(fakeRepo, '.codex', 'hooks.json'), '{"hooks":{"PreToolUse":[{"hooks":[{"command":"node .codex/helpers/plexer-hooks.cjs"}]}]}}\n', 'utf8');

            const shimBin = join(process.env.HOME || '', '.cache', 'plexer', 'bin', 'plexer-shim');
            if (!existsSync(shimBin)) return;
            const res = spawnSync('sh', [HOOK_RUNNER, globalShim, 'codex-pre-tool'], {
                cwd: fakeRepo,
                input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rg foo src/' }, cwd: fakeRepo }),
                encoding: 'utf8',
                env: { ...process.env, HOME: fakeHome, CODEX_HOME: join(fakeHome, '.codex'), CODEX_PROJECT_DIR: fakeRepo, PLEXER_SHIM_BIN: shimBin, PLEXER_NO_DAEMON: '1' },
            });
            assert.equal(res.status, 0, res.stderr);
            assert.equal(res.stdout.trim(), '{}', 'global shim dedups cleanly in C99 when local .codex/hooks.json exists');
            assert.doesNotMatch(res.stdout, /fromNode/);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
