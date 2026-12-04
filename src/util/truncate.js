/**
 * Shared fence-safe byte/character truncation helpers (`src/util/truncate.js`).
 * Ensures truncated markdown snippets never leave dangling unclosed ``` code fences.
 */

/**
 * Close any unclosed triple-backtick markdown fence in `text`.
 * When `dropTrailingFenceThreshold > 0` and the last opening fence starts past that
 * character index, drops the partial trailing fence block instead of closing it empty.
 */
export function closeUnclosedFence(text, { dropTrailingFenceThreshold = 0 } = {}) {
    if (!text || typeof text !== 'string')
        return text ?? '';
    const fences = (text.match(/^[ \t]*```/gm) || []).length;
    if (fences % 2 === 0)
        return text;
    if (dropTrailingFenceThreshold > 0) {
        const lastOpen = text.lastIndexOf('\n```');
        if (lastOpen > dropTrailingFenceThreshold)
            return text.slice(0, lastOpen);
    }
    return `${text}\n\`\`\``;
}

/**
 * Truncate `text` to fit within `maxBytes` UTF-8 bytes on line boundaries while
 * preserving balanced ``` code fences and appending an optional `footer`.
 */
export function truncateFenceSafeBytes(
    text,
    maxBytes,
    { footer = '', minKeepLines = 0, reserveBytes = 12 } = {},
) {
    const raw = String(text ?? '');
    if (Buffer.byteLength(raw, 'utf8') <= maxBytes)
        return raw;

    const footerBytes = footer ? Buffer.byteLength(footer, 'utf8') + 1 : 0;
    const budget = Math.max(120, maxBytes - footerBytes - reserveBytes);
    const lines = raw.split('\n');
    const kept = [];
    let bytes = 0;
    let inFence = false;

    for (const line of lines) {
        const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length > 0 ? 1 : 0);
        if (bytes + lineBytes > budget && kept.length >= minKeepLines)
            break;
        kept.push(line);
        bytes += lineBytes;
        if (line.trimStart().startsWith('```'))
            inFence = !inFence;
    }

    if (inFence)
        kept.push('```');
    if (footer)
        kept.push(footer);
    return kept.join('\n');
}
