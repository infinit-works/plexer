import '../helpers/surface-helpers.js';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { makeTempDir } from '../helpers/surface-helpers.js';
import { buildBenchmarkData } from '../../bench/chart.js';
import { parseCodexTranscript } from '../../bench/codex-bench-helper.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

describe('Benchmark cost & telemetry regressions (RD-002, VS-006)', () => {
    it('falls back to computeApiCostUsd in armInputCostUsd when visibleOutputUsd is absent (RD-002)', (t) => {
        const benchTmp = makeTempDir(t, 'plexer-rd002-');
        const v3Dir = join(benchTmp, 'v3');
        mkdirSync(v3Dir, { recursive: true });
        // Explicitly omit inputCostUsd and visibleOutputUsd/thinkingUsd so chart.js must derive input USD
        // from token counts via computeApiCostUsd instead of counting full apiCostUsd (output included) as input!
        const mkArm = (uncached, cacheRead, output, apiCostUsd) => ({
            turns: 2,
            calls: 2,
            totalMs: 1000,
            cumulativeInputTokens: uncached + cacheRead,
            uncachedInputTokens: uncached,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: 0,
            totalModelOutputTokens: output,
            apiCostUsd,
            resolved: true,
        });
        // frontier-a list rates: $3.00/M uncached, $0.15/M cacheRead, $15.00/M output
        // cold:   input = 100k*3/1M ($0.30) + 200k*0.15/1M ($0.03) = $0.33; output = 100k*15/1M ($1.50); total = $1.83
        // plexer: input =  50k*3/1M ($0.15) + 100k*0.15/1M ($0.015) = $0.165; output = 50k*15/1M ($0.75); total = $0.915
        writeFileSync(join(v3Dir, 'results-v3-frontier-a-high.json'), JSON.stringify({
            model: 'frontier-a-high',
            tasks: [{
                id: 'P1',
                cold: mkArm(100_000, 200_000, 100_000, 1.83),
                plexer: mkArm(50_000, 100_000, 50_000, 0.915),
            }],
        }));

        const data = buildBenchmarkData(benchTmp);
        const entry = data.v3Models.find((m) => m.modelKey === 'frontier-a-high');
        assert.ok(entry?.stats, 'expected v3Models entry for frontier-a-high');
        // Input USD must be $0.33 / $0.165 — NOT $1.83 / $0.915 (which would be a >5x output-inflated bug).
        assert.ok(Math.abs(entry.stats.coldInputUsd - 0.33) < 1e-4, `expected cold input USD ~0.33, got ${entry.stats.coldInputUsd}`);
        assert.ok(Math.abs(entry.stats.plexerInputUsd - 0.165) < 1e-4, `expected plexer input USD ~0.165, got ${entry.stats.plexerInputUsd}`);
        assert.ok(Math.abs(entry.stats.coldUsd - 1.83) < 1e-4);
        assert.ok(Math.abs(entry.stats.plexerUsd - 0.915) < 1e-4);
    });

    it('does not count rules/AGENTS.md post-edit notice prose as a triggered post-edit drift notice (VS-006)', (t) => {
        const tmp = makeTempDir(t, 'plexer-vs006-');
        const agentsMd = readFileSync(join(REPO_ROOT, 'rules', 'AGENTS.md'), 'utf8');
        const txPath = join(tmp, 'codex-tx.jsonl');
        writeFileSync(txPath, [
            JSON.stringify({
                type: 'event_msg',
                payload: {
                    type: 'user_message',
                    message: `<INSTRUCTIONS>\n${agentsMd}\n</INSTRUCTIONS>\nSolve the task.`,
                },
            }),
            JSON.stringify({
                type: 'response_item',
                payload: {
                    type: 'function_call',
                    name: 'exec_command',
                    call_id: 'c1',
                    arguments: JSON.stringify({ cmd: 'echo ok' }),
                },
            }),
        ].join('\n') + '\n', 'utf8');

        const parsed = parseCodexTranscript(txPath, { arm: 'plexer' });
        assert.equal(parsed.postToolDriftTriggered, false, 'AGENTS.md rules prose must never trigger postToolDriftTriggered');
    });
});
