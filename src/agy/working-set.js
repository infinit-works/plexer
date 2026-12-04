/**
 * Proactive Compaction Cliff Guard & Working-Set Anchor (`src/agy/working-set.js`).
 *
 * Tracks live conversation context size via O(1) tail reads of `transcript.jsonl`,
 * issues a single-shot advisory before the 200K 2x pricing cliff, and maintains a
 * compact deterministic working-set anchor (edited files, touched symbols, last test
 * status) so post-`/compact` turns resume without cold rediscovery reads.
 */
import { existsSync, openSync, readSync, statSync } from 'node:fs';
import { tryCloseSync } from '../util/fs.js';

const TAIL_WINDOW_BYTES = 48 * 1024;

function extractMetricsFromPlannerResponse(ev) {
    const inputTokens = Number(ev.input_tokens || 0);
    const cacheReadTokens = Number(ev.cache_read_tokens || 0);
    const cacheCreateTokens = Number(ev.cache_creation_tokens ?? ev.cache_creation_input_tokens ?? 0);
    const totalInput = inputTokens + cacheReadTokens + cacheCreateTokens;
    if (!(totalInput > 0)) return null;
    return {
        inputTokens: totalInput,
        cacheReadTokens,
        outputTokens: Number(ev.output_tokens || 0),
        model: String(ev.model || ''),
        stepIndex: Number(ev.step_index || 0),
    };
}

function extractMetricsFromUsageObject(ev) {
    const usage = ev?.message?.usage ?? ev?.usage;
    if (!usage || typeof usage !== 'object') return null;
    const cacheReadTokens = Number(usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? 0);
    const cacheCreateTokens = Number(usage.cache_creation_input_tokens ?? 0);
    const totalInput = Number(usage.input_tokens ?? 0) + cacheReadTokens + cacheCreateTokens;
    if (!(totalInput > 0)) return null;
    return {
        inputTokens: totalInput,
        cacheReadTokens,
        outputTokens: Number(usage.output_tokens || 0),
        model: String(ev?.message?.model ?? ev?.model ?? ''),
        stepIndex: Number(ev.step_index || 0),
    };
}

function parseUsageTelemetryLine(line) {
    const l = line.trim();
    if (!l || (!l.includes('PLANNER_RESPONSE') && !l.includes('"usage"'))) return null;
    let ev;
    try { ev = JSON.parse(l); } catch { return null; }
    if (ev.type === 'PLANNER_RESPONSE') return extractMetricsFromPlannerResponse(ev);
    return extractMetricsFromUsageObject(ev);
}

/**
 * O(1) tail scan of `transcript.jsonl` to read the latest `PLANNER_RESPONSE` token telemetry.
 */
export function readLatestContextMetricsFast(transcriptPath) {
    if (!transcriptPath || !existsSync(transcriptPath)) return null;
    let fd;
    try {
        const st = statSync(transcriptPath);
        if (!st.isFile() || st.size === 0) return null;
        const readSize = Math.min(st.size, TAIL_WINDOW_BYTES);
        const startPos = Math.max(0, st.size - readSize);
        const buf = Buffer.allocUnsafe(readSize);
        fd = openSync(transcriptPath, 'r');
        const n = readSync(fd, buf, 0, readSize, startPos);
        const lines = buf.toString('utf8', 0, n).split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
            const metrics = parseUsageTelemetryLine(lines[i]);
            if (metrics) return metrics;
        }
        return null;
    } catch {
        return null;
    } finally {
        if (fd !== undefined) tryCloseSync(fd);
    }
}

/**
 * Record an edit or test status into the session's compact working-set anchor.
 */
export function recordWorkingSetEdit(agyState, relFile, symbolName = null) {
    if (!agyState || typeof agyState !== 'object' || !relFile) return;
    agyState.workingSet = agyState.workingSet && typeof agyState.workingSet === 'object'
        ? agyState.workingSet
        : { editedFiles: [], symbols: [], lastCheck: null };
    const ws = agyState.workingSet;
    ws.editedFiles = Array.isArray(ws.editedFiles) ? ws.editedFiles : [];
    ws.symbols = Array.isArray(ws.symbols) ? ws.symbols : [];
    if (!ws.editedFiles.includes(relFile)) {
        ws.editedFiles.push(relFile);
        if (ws.editedFiles.length > 8) ws.editedFiles.shift();
    }
    if (symbolName && !ws.symbols.includes(symbolName)) {
        ws.symbols.push(symbolName);
        if (ws.symbols.length > 10) ws.symbols.shift();
    }
}

export function recordWorkingSetCheck(agyState, cmdSummary, exitCode) {
    if (!agyState || typeof agyState !== 'object' || !cmdSummary) return;
    agyState.workingSet = agyState.workingSet && typeof agyState.workingSet === 'object'
        ? agyState.workingSet
        : { editedFiles: [], symbols: [], lastCheck: null };
    agyState.workingSet.lastCheck = {
        cmd: String(cmdSummary).slice(0, 72),
        exitCode: Number(exitCode) || 0,
        at: Date.now(),
    };
}

/**
 * Render the saved Working-Set Anchor (<= 550B) for post-`/compact` hydration.
 */
export function formatWorkingSetAnchor(agyState, maxBytes = 550) {
    const ws = agyState?.workingSet;
    if (!ws || typeof ws !== 'object') return null;
    const files = Array.isArray(ws.editedFiles) ? ws.editedFiles : [];
    const syms = Array.isArray(ws.symbols) ? ws.symbols : [];
    const check = ws.lastCheck;
    if (files.length === 0 && syms.length === 0 && !check) return null;

    const parts = [];
    if (files.length) parts.push(`edited: ${files.join(', ')}`);
    if (syms.length) parts.push(`symbols: ${syms.join(', ')}`);
    if (check) parts.push(`last check: \`${check.cmd}\` (exit ${check.exitCode})`);
    const text = `[plexer working-set] ${parts.join(' · ')}`;
    return Buffer.byteLength(text, 'utf8') > maxBytes ? `${text.slice(0, maxBytes - 3)}…` : text;
}

/**
 * Evaluate whether live context size crossed the warn (140K) or urgent (180K) compaction cliff.
 * Emits at most ONE short <= 120B advisory per stage (never nags on subsequent turns).
 * When `opts.preferSessionMetrics` is true (e.g. `parseAgyTranscript` already ran), uses live
 * `agyState.lastContextTokens` directly without re-reading 48KB from disk.
 */
export function evaluateCompactionCliffGuard(agyState, transcriptPath, cfg, opts = {}) {
    if (!cfg?.compactGuard || !agyState) return null;
    let inputTokens = 0;
    let cacheReadTokens = Number(agyState.lastCacheReadTokens || 0);
    if (opts.preferSessionMetrics && Number(agyState.lastContextTokens) > 0) {
        inputTokens = Number(agyState.lastContextTokens);
    } else if (transcriptPath) {
        const metrics = readLatestContextMetricsFast(transcriptPath);
        if (!metrics || metrics.inputTokens <= 0) return null;
        inputTokens = metrics.inputTokens;
        cacheReadTokens = metrics.cacheReadTokens;
    } else {
        return null;
    }

    agyState.lastContextTokens = inputTokens;
    agyState.lastCacheReadTokens = cacheReadTokens;
    const warnAt = Number(cfg.compactWarnTokens) || 140_000;
    const urgentAt = Number(cfg.compactUrgentTokens) || 180_000;
    const prevStage = agyState.compactWarnStage || null;
    const k = Math.round(inputTokens / 1000);

    if (inputTokens >= urgentAt && prevStage !== 'urgent') {
        agyState.compactWarnStage = 'urgent';
        return `[plexer] context ${k}K (near 200K 2x pricing cliff) — run /compact now; working-set anchor is saved for instant resume.`;
    }
    if (inputTokens >= warnAt && !prevStage) {
        agyState.compactWarnStage = 'warn';
        return `[plexer] context ${k}K tokens — consider /compact soon before the 200K 2x tier (working-set anchor saved).`;
    }
    return null;
}
