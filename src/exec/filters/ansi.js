/**
 * ANSI, carriage-return spinner, and whitespace normalizer (`src/exec/filters/ansi.js`).
 */

// CSI sequences (\x1b[...letter), OSC sequences (\x1b]...BEL/ST), and simple 2-byte escapes
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const SPINNER_LINE_RE = /^\s*(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷|/\\-]\s+(?:Loading|Running|Building|Installing|Fetching|Resolving|Compiling|Downloading|Checking)\b.*|(?:\d+%|\[\s*#*\s*\])\s*)$/i;

export function stripAnsi(text) {
    return String(text ?? '').replace(ANSI_RE, '');
}

/**
 * Resolve terminal carriage-return overwrites (`a\rb` -> `b`) per line while keeping `\r\n` intact.
 */
export function collapseCarriageReturns(text) {
    const normalized = String(text ?? '').replace(/\r\n/g, '\n');
    if (!normalized.includes('\r')) return normalized;
    return normalized
        .split('\n')
        .map((line) => {
            if (!line.includes('\r')) return line;
            const parts = line.split('\r');
            for (let i = parts.length - 1; i >= 0; i--) {
                if (parts[i].trim().length > 0) return parts[i];
            }
            return '';
        })
        .join('\n');
}

export function normalizeTerminalOutput(raw) {
    const clean = collapseCarriageReturns(stripAnsi(raw));
    const lines = clean.split('\n');
    const out = [];
    let blankRun = 0;
    for (const rawLine of lines) {
        const line = rawLine.replace(/[ \t]+$/g, '');
        if (SPINNER_LINE_RE.test(line)) continue;
        if (line.length === 0) {
            blankRun++;
            if (blankRun <= 1) out.push('');
        } else {
            blankRun = 0;
            out.push(line);
        }
    }
    while (out.length > 0 && out[out.length - 1] === '') out.pop();
    return out.join('\n');
}

export function foldRepeatedLines(lines, minRun = 4) {
    const out = [];
    let i = 0;
    while (i < lines.length) {
        const cur = lines[i];
        let j = i + 1;
        while (j < lines.length && lines[j] === cur) j++;
        const runLen = j - i;
        if (runLen >= minRun && cur.trim().length > 0) {
            out.push(cur);
            out.push(`  … (×${runLen - 1} identical lines omitted)`);
        } else {
            for (let k = i; k < j; k++) out.push(lines[k]);
        }
        i = j;
    }
    return out;
}

export function formatSpillHint(rawBytes, spillPath) {
    if (!spillPath) return '';
    return `[full ${rawBytes}B saved: ${spillPath} — inspect with read_file]`;
}

export function appendSpillHint(text, spillHint, maxBytes = 6000) {
    if (!spillHint) return text;
    if (text.includes(spillHint)) return text;
    const hintBytes = Buffer.byteLength(spillHint, 'utf8') + 1;
    if (Buffer.byteLength(text, 'utf8') + hintBytes <= maxBytes) {
        return text ? `${text}\n${spillHint}` : spillHint;
    }
    const lines = text.split('\n');
    const budget = Math.max(200, maxBytes - hintBytes);
    const kept = [];
    let bytes = 0;
    for (const line of lines) {
        const lb = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0);
        if (bytes + lb > budget && kept.length > 0) break;
        kept.push(line);
        bytes += lb;
    }
    return kept.length > 0 ? `${kept.join('\n')}\n${spillHint}` : spillHint;
}

export function capHeadTailBytes(text, maxBytes, spillHint = '') {
    const rawBytes = Buffer.byteLength(text, 'utf8');
    if (rawBytes <= maxBytes) return { text, truncated: false };
    const hintSuffix = spillHint ? `\n${spillHint}` : '';
    const budget = Math.max(400, maxBytes - Buffer.byteLength(hintSuffix, 'utf8') - 96);
    const headBudget = Math.floor(budget * 0.55);
    const tailBudget = budget - headBudget;

    const lines = text.split('\n');
    const head = [];
    let hBytes = 0;
    let headIdx = 0;
    while (headIdx < lines.length) {
        const b = Buffer.byteLength(lines[headIdx], 'utf8') + 1;
        if (hBytes + b > headBudget && head.length > 0) break;
        head.push(lines[headIdx]);
        hBytes += b;
        headIdx++;
    }

    const tail = [];
    let tBytes = 0;
    let tailIdx = lines.length - 1;
    while (tailIdx >= headIdx) {
        const b = Buffer.byteLength(lines[tailIdx], 'utf8') + 1;
        if (tBytes + b > tailBudget && tail.length > 0) break;
        tail.push(lines[tailIdx]);
        tBytes += b;
        tailIdx--;
    }
    tail.reverse();

    const omittedLines = Math.max(0, tailIdx - headIdx + 1);
    const marker = `… (${omittedLines} lines / ${Math.max(0, rawBytes - hBytes - tBytes)}B omitted) …`;
    const merged = [...head, marker, ...tail].join('\n') + hintSuffix;
    return { text: merged, truncated: true };
}
