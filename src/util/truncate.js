export function closeUnclosedFence(text, { dropTrailingFenceThreshold = 0 } = {}) {
    if (!text || typeof text !== 'string') return text ?? '';
    if (((text.match(/^[ \t]*```/gm) || []).length % 2) === 0) return text;
    if (dropTrailingFenceThreshold > 0) {
        const lastOpen = text.lastIndexOf('\n```');
        if (lastOpen > dropTrailingFenceThreshold) return text.slice(0, lastOpen);
    }
    return `${text}\n\`\`\``;
}

export function truncateFenceSafeBytes(text, maxBytes, { footer = '', minKeepLines = 0, reserveBytes = 12 } = {}) {
    const raw = String(text ?? '');
    if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw;
    const budget = Math.max(120, maxBytes - (footer ? Buffer.byteLength(footer, 'utf8') + 1 : 0) - reserveBytes);
    const kept = [];
    let bytes = 0, inFence = false;
    for (const line of raw.split('\n')) {
        const lb = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0);
        if (bytes + lb > budget && kept.length >= minKeepLines) break;
        kept.push(line);
        bytes += lb;
        if (line.trimStart().startsWith('```')) inFence = !inFence;
    }
    if (inFence) kept.push('```');
    if (footer) kept.push(footer);
    return kept.join('\n');
}

export function truncateUtf8Bytes(text, maxBytes, suffix = '…') {
    const raw = String(text ?? '');
    if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw;
    const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
    let out = '', used = 0;
    for (const ch of raw) {
        const cb = Buffer.byteLength(ch, 'utf8');
        if (used + cb > budget) break;
        out += ch;
        used += cb;
    }
    return `${out}${suffix}`;
}
