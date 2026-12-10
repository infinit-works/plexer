import { ANSI_RE, stripAnsi } from '../../util/ansi.js';
export { ANSI_RE, stripAnsi };
const SPINNER_LINE_RE = /^\s*(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷|/\\-]\s+(?:Loading|Running|Building|Installing|Fetching|Resolving|Compiling|Downloading|Checking)\b.*|(?:\d+%|\[\s*#*\s*\])\s*)$/i;

function collapseCarriageReturns(text) {
    const norm = String(text ?? '').replace(/\r\n/g, '\n');
    if (!norm.includes('\r')) return norm;
    return norm.split('\n').map((line) => {
        if (!line.includes('\r')) return line;
        const parts = line.split('\r');
        for (let i = parts.length - 1; i >= 0; i--) if (parts[i].trim().length > 0) return parts[i];
        return '';
    }).join('\n');
}

export function normalizeTerminalOutput(raw) {
    const out = [];
    let blankRun = 0;
    for (const rawLine of collapseCarriageReturns(stripAnsi(raw)).split('\n')) {
        const line = rawLine.replace(/[ \t]+$/g, '');
        if (SPINNER_LINE_RE.test(line)) continue;
        if (line.length === 0) {
            if (++blankRun <= 1) out.push('');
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
    for (let i = 0; i < lines.length; ) {
        let j = i + 1;
        while (j < lines.length && lines[j] === lines[i]) j++;
        if (j - i >= minRun && lines[i].trim().length > 0) {
            out.push(lines[i], `  … (×${j - i - 1} identical lines omitted)`);
        } else {
            for (let k = i; k < j; k++) out.push(lines[k]);
        }
        i = j;
    }
    return out;
}

export const formatSpillHint = (rawBytes, spillPath) => (spillPath ? `[full ${rawBytes}B saved: ${spillPath} — inspect with read_file]` : '');

function sliceHeadTailLines(lines, headBudget, tailBudget, { forceFirst = false, truncateSingleTail = false } = {}) {
    const head = [];
    let hBytes = 0, headIdx = 0;
    while (headIdx < lines.length) {
        const lb = Buffer.byteLength(lines[headIdx], 'utf8') + (head.length > 0 || forceFirst ? 1 : 0);
        if (hBytes + lb > headBudget && (!forceFirst || head.length > 0)) break;
        head.push(lines[headIdx++]);
        hBytes += lb;
    }
    const tail = [];
    let tBytes = 0, tailIdx = lines.length - 1;
    while (tailIdx >= headIdx) {
        const lb = Buffer.byteLength(lines[tailIdx], 'utf8') + (tail.length > 0 || forceFirst ? 1 : 0);
        if (tBytes + lb > tailBudget) {
            if (truncateSingleTail && tail.length === 0) {
                const buf = Buffer.from(lines[tailIdx--], 'utf8');
                tail.push(buf.subarray(Math.max(0, buf.length - tailBudget)).toString('utf8'));
            }
            if (!forceFirst || tail.length > 0) break;
        }
        tail.push(lines[tailIdx--]);
        tBytes += lb;
    }
    tail.reverse();
    return { head, tail, headIdx, tailIdx, hBytes, tBytes };
}

export function appendSpillHint(text, spillHint, maxBytes = 6000) {
    if (!spillHint || text.includes(spillHint)) return text;
    const hintBytes = Buffer.byteLength(spillHint, 'utf8') + 1;
    if (Buffer.byteLength(text, 'utf8') + hintBytes <= maxBytes) return text ? `${text}\n${spillHint}` : spillHint;
    const marker = '… [middle lines omitted] …';
    const budget = Math.max(200, maxBytes - hintBytes - Buffer.byteLength(marker, 'utf8') - 2);
    const tailBudget = Math.floor(budget * 0.55);
    const { head, tail, headIdx, tailIdx } = sliceHeadTailLines(text.split('\n'), budget - tailBudget, tailBudget, { truncateSingleTail: true });
    const parts = [];
    if (head.length > 0) parts.push(head.join('\n'));
    if (tailIdx >= headIdx && head.length > 0 && tail.length > 0) parts.push(marker);
    if (tail.length > 0) parts.push(tail.join('\n'));
    return parts.length > 0 ? `${parts.join('\n')}\n${spillHint}` : spillHint;
}

export function capHeadTailBytes(text, maxBytes, spillHint = '') {
    const rawBytes = Buffer.byteLength(text, 'utf8');
    if (rawBytes <= maxBytes) return { text, truncated: false };
    const hintSuffix = spillHint ? `\n${spillHint}` : '';
    const budget = Math.max(400, maxBytes - Buffer.byteLength(hintSuffix, 'utf8') - 96);
    const headBudget = Math.floor(budget * 0.55);
    const { head, tail, headIdx, tailIdx, hBytes, tBytes } = sliceHeadTailLines(text.split('\n'), headBudget, budget - headBudget, { forceFirst: true });
    const omitted = Math.max(0, tailIdx - headIdx + 1);
    const marker = `… (${omitted} lines / ${Math.max(0, rawBytes - hBytes - tBytes)}B omitted) …`;
    return { text: [...head, marker, ...tail].join('\n') + hintSuffix, truncated: true };
}
