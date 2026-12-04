/**
 * Deterministic git inspection output filter (`src/exec/filters/git.js`).
 */
import { capHeadTailBytes } from './ansi.js';

const GIT_INSPECT_RE = /\bgit\s+(?:-C\s+\S+\s+)?(status|diff|log|show|branch|blame|stash)\b/i;

export function detectGitSubcommand(cmd) {
    const m = GIT_INSPECT_RE.exec(String(cmd || ''));
    return m ? m[1].toLowerCase() : null;
}

function filterGitStatus(normalized, maxBytes, spillHint) {
    const lines = normalized.split('\n');
    if (lines.length <= 40 && Buffer.byteLength(normalized, 'utf8') <= maxBytes) {
        return { text: normalized, truncated: false, filtered: false };
    }
    // Group verbose lists by top-level directory when >40 lines
    const headerLines = [];
    const byDir = new Map();
    let groupedCount = 0;
    for (const line of lines) {
        const m = /^([?MADRCU!][ ?MADRCU!]| [?MADRCU!])\s+(.+)$/.exec(line)
            || /^(\t(?:modified|new file|deleted|renamed|copied|both modified|both added|deleted by us|deleted by them):\s+|\t)(\S.*)$/.exec(line);
        if (!m || line.startsWith('On branch') || line.startsWith('Your branch') || line.startsWith('Changes ') || line.startsWith('Untracked ') || line.startsWith('## ')) {
            headerLines.push(line);
            continue;
        }
        if (headerLines.length < 25 && lines.length <= 60) {
            headerLines.push(line);
            continue;
        }
        const pathPart = m[2].trim();
        const dir = pathPart.includes('/') ? pathPart.split('/').slice(0, 2).join('/') + '/' : '(root)';
        const list = byDir.get(dir) ?? [];
        list.push(line.trim());
        byDir.set(dir, list);
        groupedCount++;
    }
    if (groupedCount === 0) {
        const capped = capHeadTailBytes(normalized, maxBytes, spillHint);
        return { text: capped.text, truncated: capped.truncated, filtered: capped.truncated };
    }
    const out = [...headerLines];
    for (const [dir, items] of [...byDir.entries()].sort((a, b) => b[1].length - a[1].length)) {
        if (items.length <= 4) {
            for (const it of items) out.push(`  ${it}`);
        } else {
            out.push(`  ${dir} (${items.length} files): ${items.slice(0, 3).join(', ')}, … +${items.length - 3} more`);
        }
    }
    const text = `[plexer exec · git status · ${groupedCount} entries grouped]\n` + out.join('\n');
    const capped = capHeadTailBytes(text, maxBytes, spillHint);
    return { text: capped.text, truncated: true, filtered: true };
}

function filterGitDiff(normalized, maxBytes, spillHint) {
    // Strip low-signal `index sha..sha mode` and `diff --git a/x b/x` repetition first
    const lines = normalized.split('\n');
    const cleaned = [];
    const fileStats = [];
    let curFile = null;
    let added = 0;
    let removed = 0;

    const flushStat = () => {
        if (curFile) fileStats.push({ file: curFile, added, removed });
        curFile = null;
        added = 0;
        removed = 0;
    };

    for (const line of lines) {
        if (line.startsWith('diff --git ')) {
            flushStat();
            const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
            curFile = m ? m[2] : line.slice(11);
            cleaned.push(`=== ${curFile} ===`);
            continue;
        }
        if (/^(?:index [0-9a-f]+\.\.[0-9a-f]+|--- a\/|\+\+\+ b\/|new file mode |old mode |new mode )/.test(line)) {
            continue;
        }
        if (line.startsWith('+') && !line.startsWith('+++')) added++;
        else if (line.startsWith('-') && !line.startsWith('---')) removed++;
        cleaned.push(line);
    }
    flushStat();

    const compactText = cleaned.join('\n');
    if (Buffer.byteLength(compactText, 'utf8') <= maxBytes) {
        const filtered = compactText.length < normalized.length;
        return { text: compactText, truncated: false, filtered };
    }

    // Oversized diff: emit full file-level +/- stat summary + bounded leading hunks + spill hint
    const statHeader = [
        `[plexer exec · git diff · ${fileStats.length} files, ${Buffer.byteLength(normalized, 'utf8')}B raw -> stat + bounded hunks]`,
        ...fileStats.slice(0, 40).map((f) => `  ${f.file} (+${f.added}/-${f.removed})`),
        ...(fileStats.length > 40 ? [`  … +${fileStats.length - 40} more files`] : []),
        '',
    ].join('\n');
    const remaining = Math.max(800, maxBytes - Buffer.byteLength(statHeader, 'utf8'));
    const bodyCap = capHeadTailBytes(compactText, remaining, spillHint);
    return { text: statHeader + bodyCap.text, truncated: true, filtered: true };
}

export function filterGitOutput(cmd, normalized, { maxBytes = 6000, spillHint = '' } = {}) {
    const sub = detectGitSubcommand(cmd);
    if (sub === 'status') return filterGitStatus(normalized, maxBytes, spillHint);
    if (sub === 'diff' || sub === 'show') return filterGitDiff(normalized, maxBytes, spillHint);
    const capped = capHeadTailBytes(normalized, maxBytes, spillHint);
    return { text: capped.text, truncated: capped.truncated, filtered: capped.truncated };
}
