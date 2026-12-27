import { ANSI_RE, stripAnsi } from "../../util/ansi.js";
export { ANSI_RE, stripAnsi };
const SPINNER_LINE_RE =
    /^\s*(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷|/\\-]\s+(?:Loading|Running|Building|Installing|Fetching|Resolving|Compiling|Downloading|Checking)\b.*|(?:\d+%|\[\s*#*\s*\])\s*)$/i;

function collapseCarriageReturns(text) {
    const norm = String(text ?? "").replace(/\r\n/g, "\n");
    if (!norm.includes("\r")) return norm;
    return norm
        .split("\n")
        .map((line) => {
            if (!line.includes("\r")) return line;
            const parts = line.split("\r");
            for (let i = parts.length - 1; i >= 0; i--) if (parts[i].trim().length > 0) return parts[i];
            return "";
        })
        .join("\n");
}

export function normalizeTerminalOutput(raw) {
    const out = [];
    let blankRun = 0;
    for (const rawLine of collapseCarriageReturns(stripAnsi(raw)).split("\n")) {
        const line = rawLine.replace(/[ \t]+$/g, "");
        if (SPINNER_LINE_RE.test(line)) continue;
        if (line.length === 0) {
            if (++blankRun <= 1) out.push("");
        } else {
            blankRun = 0;
            out.push(line);
        }
    }
    while (out.length > 0 && out[out.length - 1] === "") out.pop();
    return out.join("\n");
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

const CMD_PREFIX_RE =
    /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+|env\s+(?:(?:-[i0v]+|--ignore-environment|--null)\s+|(?:-[CuS]|--chdir|--unset|--split-string)\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*|time\s+(?:-\S+\s+)*|timeout\s+(?:(?:--signal|-s|--kill-after|-k)\s+\S+\s+|--(?:signal|kill-after)=\S+\s+|-[a-zA-Z]+\s+)*\S+\s+|npx\s+(?:--no-install\s+)?|pnpm\s+exec\s+|yarn\s+exec\s+)*/i;

export const stripQuoted = (s) => String(s || "").replace(/'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"/g, '""');

export function stripLeadingCmdWrappers(cmd) {
    const unquoted = stripQuoted(cmd).trim();
    const tail =
        unquoted
            .split(/&&|\|\||;|\n/)
            .map((s) => s.trim())
            .filter(Boolean)
            .pop() ?? "";
    return tail.replace(CMD_PREFIX_RE, "").trim();
}

export const formatSpillHint = (rawBytes, spillPath, { partial = false } = {}) =>
    spillPath
        ? `[${partial ? `partial captured ${rawBytes}B` : `full ${rawBytes}B`} saved: ${spillPath} — inspect with read_file]`
        : "";

export function sliceUtf8Head(str, maxBytes) {
    if (maxBytes <= 0) return "";
    const buf = Buffer.from(str, "utf8");
    if (buf.length <= maxBytes) return str;
    let end = maxBytes;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
    return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(str, maxBytes) {
    if (maxBytes <= 0) return "";
    const buf = Buffer.from(str, "utf8");
    if (buf.length <= maxBytes) return str;
    let start = Math.max(0, buf.length - maxBytes);
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
    return buf.subarray(start).toString("utf8");
}

function sliceHeadTailLines(lines, headBudget, tailBudget, { forceFirst = false, truncateSingleTail = false } = {}) {
    const head = [];
    let hBytes = 0,
        headIdx = 0;
    while (headIdx < lines.length) {
        const line = lines[headIdx];
        const lb = Buffer.byteLength(line, "utf8") + (head.length > 0 ? 1 : 0);
        if (hBytes + lb > headBudget) {
            if (forceFirst && head.length === 0) {
                const clipped = sliceUtf8Head(line, headBudget);
                head.push(clipped);
                hBytes = Buffer.byteLength(clipped, "utf8");
                headIdx++;
            }
            break;
        }
        head.push(line);
        hBytes += lb;
        headIdx++;
    }
    const tail = [];
    let tBytes = 0,
        tailIdx = lines.length - 1;
    while (tailIdx >= headIdx) {
        const line = lines[tailIdx];
        const lb = Buffer.byteLength(line, "utf8") + (tail.length > 0 ? 1 : 0);
        if (tBytes + lb > tailBudget) {
            if (truncateSingleTail && tail.length === 0) {
                const clipped = sliceUtf8Tail(line, tailBudget);
                tail.push(clipped);
                tBytes = Buffer.byteLength(clipped, "utf8");
                tailIdx--;
            }
            break;
        }
        tail.push(line);
        tBytes += lb;
        tailIdx--;
    }
    tail.reverse();
    return { head, tail, headIdx, tailIdx, hBytes, tBytes };
}

export function appendSpillHint(text, spillHint, maxBytes = 6000) {
    if (!spillHint || text.includes(spillHint)) return text;
    const hintBytes = Buffer.byteLength(spillHint, "utf8") + 1;
    if (Buffer.byteLength(text, "utf8") + hintBytes <= maxBytes) return text ? `${text}\n${spillHint}` : spillHint;
    const marker = "… [middle lines omitted] …";
    const budget = Math.max(0, maxBytes - hintBytes - Buffer.byteLength(marker, "utf8") - 2);
    if (budget < 32) return sliceUtf8Head(spillHint, maxBytes);
    const tailBudget = Math.floor(budget * 0.55);
    const { head, tail, headIdx, tailIdx } = sliceHeadTailLines(text.split("\n"), budget - tailBudget, tailBudget, {
        truncateSingleTail: true,
    });
    const parts = [];
    if (head.length > 0) parts.push(head.join("\n"));
    if (tailIdx >= headIdx && head.length > 0 && tail.length > 0) parts.push(marker);
    if (tail.length > 0) parts.push(tail.join("\n"));
    const out = parts.length > 0 ? `${parts.join("\n")}\n${spillHint}` : spillHint;
    return Buffer.byteLength(out, "utf8") <= maxBytes ? out : sliceUtf8Head(out, maxBytes);
}

export function capHeadTailBytes(text, maxBytes, spillHint = "") {
    const rawBytes = Buffer.byteLength(text, "utf8");
    const limit = Math.max(0, Number(maxBytes) || 0);
    if (rawBytes <= limit) return { text, truncated: false };
    const hintSuffix = spillHint ? `\n${spillHint}` : "";
    const hintBytes = Buffer.byteLength(hintSuffix, "utf8");
    if (limit <= hintBytes + 32) {
        return { text: sliceUtf8Head(spillHint || text, limit), truncated: true };
    }
    const markerReserve = 64;
    const budget = Math.max(16, limit - hintBytes - markerReserve);
    const headBudget = Math.max(8, Math.floor(budget * 0.55));
    const tailBudget = Math.max(8, budget - headBudget);
    const { head, tail, headIdx, tailIdx, hBytes, tBytes } = sliceHeadTailLines(
        text.split("\n"),
        headBudget,
        tailBudget,
        { forceFirst: true, truncateSingleTail: true },
    );
    const omitted = Math.max(0, tailIdx - headIdx + 1);
    const marker = `… (${omitted} lines / ${Math.max(0, rawBytes - hBytes - tBytes)}B omitted) …`;
    const assembled = [...head, marker, ...tail].join("\n") + hintSuffix;
    if (Buffer.byteLength(assembled, "utf8") <= limit) {
        return { text: assembled, truncated: true };
    }
    const bodyBudget = Math.max(0, limit - hintBytes - Buffer.byteLength(marker, "utf8") - 2);
    const tightHead = sliceUtf8Head(text, Math.floor(bodyBudget * 0.55));
    const tightTail = sliceUtf8Tail(text, Math.max(0, bodyBudget - Buffer.byteLength(tightHead, "utf8")));
    const tight = `${tightHead}\n${marker}\n${tightTail}${hintSuffix}`;
    return { text: Buffer.byteLength(tight, "utf8") <= limit ? tight : sliceUtf8Head(tight, limit), truncated: true };
}
