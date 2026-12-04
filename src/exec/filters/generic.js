/**
 * Generic deterministic terminal output compressor (`src/exec/filters/generic.js`).
 * Handles directory listings (`ls`, `find`, `tree`), repeated log lines, and bounded head+tail capping.
 */
import { capHeadTailBytes, foldRepeatedLines } from './ansi.js';

const LIST_CMD_RE = /^\s*(?:env\s+-C\s+\S+\s+)?(?:ls|find|fd|tree)\b/;

function filterDirectoryListing(normalized, maxBytes, spillHint) {
    const lines = normalized.split('\n').filter((l) => l.trim().length > 0);
    if (lines.length <= 60 && Buffer.byteLength(normalized, 'utf8') <= maxBytes) {
        return { text: normalized, truncated: false, filtered: false };
    }
    const byDir = new Map();
    const rootItems = [];
    for (const line of lines) {
        if (line.startsWith('total ')) continue;
        const slash = line.indexOf('/');
        if (slash > 0 && !line.startsWith('d') && !line.startsWith('-')) {
            const top = line.slice(0, slash + 1);
            const list = byDir.get(top) ?? [];
            list.push(line.slice(slash + 1));
            byDir.set(top, list);
        } else {
            rootItems.push(line);
        }
    }
    if (byDir.size >= 2) {
        const out = [`[plexer exec · listing · ${lines.length} entries grouped]`];
        if (rootItems.length) out.push(`  (root: ${rootItems.length}) ${rootItems.slice(0, 8).join(', ')}${rootItems.length > 8 ? `, … +${rootItems.length - 8}` : ''}`);
        for (const [dir, items] of [...byDir.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 40)) {
            out.push(`  ${dir} (${items.length}): ${items.slice(0, 5).join(', ')}${items.length > 5 ? `, … +${items.length - 5}` : ''}`);
        }
        const capped = capHeadTailBytes(out.join('\n'), maxBytes, spillHint);
        return { text: capped.text, truncated: true, filtered: true };
    }
    const capped = capHeadTailBytes(lines.join('\n'), maxBytes, spillHint);
    return { text: capped.text, truncated: capped.truncated, filtered: capped.truncated };
}

function isPlainListingCommand(cmd) {
    const raw = String(cmd || '');
    if (!LIST_CMD_RE.test(raw)) return false;
    const unquoted = raw.replace(/'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"/g, '""');
    if (/[|;&\n]/.test(unquoted)) return false;
    if (/\s-exec(?:dir)?\b/.test(unquoted)) return false;
    return true;
}

export function filterGenericOutput(cmd, normalized, { maxBytes = 6000, spillHint = '' } = {}) {
    if (isPlainListingCommand(cmd)) {
        return filterDirectoryListing(normalized, maxBytes, spillHint);
    }
    const lines = normalized.split('\n');
    const folded = foldRepeatedLines(lines, 4);
    const joined = folded.join('\n');
    const foldedDelta = lines.length - folded.length;
    const capped = capHeadTailBytes(joined, maxBytes, spillHint);
    return {
        text: capped.text,
        truncated: capped.truncated || foldedDelta > 0,
        filtered: capped.truncated || foldedDelta > 0,
    };
}
