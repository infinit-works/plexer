/**
 * Batched read-only CLI query runner (`plexer _batch`) with a shared ~9 KB
 * water-fill stdout cap so chained agent shell calls never spill to disk.
 */

import { truncateFenceSafeBytes } from '../util/truncate.js';

export const BATCH_MAX_BYTES = 8800;
export const BATCH_SUBCOMMAND_ALIASES = {
    search: 'grep',
    refs: 'callers',
    deps: 'callees',
};
export const BATCHABLE_SUBCOMMANDS = new Set([
    'read',
    'view',
    'ask',
    'callers',
    'callees',
    'impact',
    'skeleton',
    'grep',
    'map',
    'blast',
    'dossier',
    'patch',
    'rename',
]);

function normalizeBatchArgv(argv) {
    if (!Array.isArray(argv) || argv.length === 0)
        return null;
    const mapped = BATCH_SUBCOMMAND_ALIASES[argv[0]] ?? argv[0];
    if (!BATCHABLE_SUBCOMMANDS.has(mapped))
        return null;
    return mapped === argv[0] ? argv : [mapped, ...argv.slice(1)];
}

function stepBatchTokenChar(src, i, state) {
    const ch = src[i];
    if (state.quote === "'") {
        if (ch === "'") state.quote = null;
        else state.current += ch;
        state.inToken = true;
        return i + 1;
    }
    if (state.quote === '"') {
        if (ch === '"') state.quote = null;
        else if (ch === '\\' && i + 1 < src.length && '"\\$`'.includes(src[i + 1])) {
            state.current += src[i + 1];
            state.inToken = true;
            return i + 2;
        } else {
            state.current += ch;
        }
        state.inToken = true;
        return i + 1;
    }
    if (ch === "'" || ch === '"') { state.quote = ch; state.inToken = true; return i + 1; }
    if (ch === '\\' && i + 1 < src.length) { state.current += src[i + 1]; state.inToken = true; return i + 2; }
    if (/\s/.test(ch)) {
        if (state.inToken) {
            state.tokens.push(state.current);
            state.current = '';
            state.inToken = false;
        }
        return i + 1;
    }
    state.current += ch;
    state.inToken = true;
    return i + 1;
}

/**
 * Quote-preserving shell-like tokenization for batched CLI arguments.
 * Preserves spaces inside '...' and "..." as well as backslash escapes outside single quotes.
 */
function tokenizeBatchSegment(segment) {
    const src = String(segment ?? '');
    const state = { tokens: [], current: '', inToken: false, quote: null };
    for (let i = 0; i < src.length;) i = stepBatchTokenChar(src, i, state);
    if (state.inToken) state.tokens.push(state.current);
    return state.tokens;
}

function stepBatchSplitChar(joined, i, state) {
    const ch = joined[i];
    if (state.quote) {
        if (state.quote === '"' && ch === '\\' && i + 1 < joined.length) {
            state.cur += ch + joined[i + 1];
            return i + 2;
        }
        if (ch === state.quote) state.quote = null;
        state.cur += ch;
        return i + 1;
    }
    if (ch === "'" || ch === '"') { state.quote = ch; state.cur += ch; return i + 1; }
    if (ch === '\\' && i + 1 < joined.length) { state.cur += ch + joined[i + 1]; return i + 2; }
    if (ch === ';' && joined[i + 1] === ';') {
        state.segments.push(state.cur);
        state.cur = '';
        return i + 2;
    }
    state.cur += ch;
    return i + 1;
}

function splitBatchSegments(joined) {
    const state = { segments: [], cur: '', quote: null };
    for (let i = 0; i < joined.length;) i = stepBatchSplitChar(joined, i, state);
    if (state.cur.trim()) state.segments.push(state.cur);
    return state.segments;
}

function normalizeDecodedList(parsed) {
    return parsed
        .map((item) => normalizeBatchArgv(Array.isArray(item) ? item.map(String) : tokenizeBatchSegment(item)))
        .filter(Boolean);
}

function tryParseJsonArray(text) {
    try {
        const parsed = JSON.parse(text);
        return Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

export function decodeBatchPayload(rawArgs) {
    const joined = Array.isArray(rawArgs) ? rawArgs.join(' ').trim() : String(rawArgs ?? '').trim();
    if (!joined)
        return [];

    if (!joined.includes(' ')) {
        const decoded = Buffer.from(joined, 'base64url').toString('utf8');
        const parsed = tryParseJsonArray(decoded);
        if (parsed)
            return normalizeDecodedList(parsed);
    }

    if (joined.startsWith('[')) {
        const parsed = tryParseJsonArray(joined);
        if (parsed)
            return normalizeDecodedList(parsed);
    }

    return splitBatchSegments(joined)
        .map((seg) => normalizeBatchArgv(tokenizeBatchSegment(seg)))
        .filter(Boolean);
}

function trimBlockToBytes(block, maxBytes) {
    return truncateFenceSafeBytes(block.trimEnd(), maxBytes, {
        footer: '  … [truncated in batch — re-run standalone with --full if needed]',
        minKeepLines: 2,
        reserveBytes: 8,
    });
}

/**
 * Water-fill pool an array of rendered stdout blocks under `maxBytes`.
 */
export function poolBatchOutputs(blocks, maxBytes = BATCH_MAX_BYTES) {
    const clean = blocks.map((b) => String(b ?? '').trim()).filter(Boolean);
    if (clean.length === 0)
        return '';

    const full = clean.join('\n\n') + '\n';
    if (Buffer.byteLength(full, 'utf8') <= maxBytes)
        return full;

    const sepBytes = 2 * Math.max(0, clean.length - 1) + 1;
    const available = Math.max(512, maxBytes - sepBytes);
    const lengths = clean.map((b) => Buffer.byteLength(b, 'utf8'));

    // Water-fill fair per-item cap so small queries keep 100% of their output while large ones share leftover budget.
    const sorted = [...lengths].sort((a, b) => a - b);
    let remaining = available;
    let waterCap = available;
    for (let i = 0; i < sorted.length; i++) {
        const leftCount = sorted.length - i;
        const share = Math.floor(remaining / leftCount);
        if (sorted[i] <= share) {
            remaining -= sorted[i];
        }
        else {
            waterCap = share;
            break;
        }
    }

    const pooled = clean.map((b, idx) => (lengths[idx] <= waterCap ? b : trimBlockToBytes(b, waterCap)));
    return pooled.join('\n\n') + '\n';
}
