function findUnclosedFence(text) {
    let openChar = null;
    let openLen = 0;
    let openOffset = -1;
    let pos = 0;
    while (pos <= text.length) {
        const nl = text.indexOf("\n", pos);
        const end = nl === -1 ? text.length : nl;
        const line = text.slice(pos, end);
        const m = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
        if (m) {
            const marker = m[1];
            const rest = m[2];
            if (!openChar) {
                if (marker[0] !== "`" || !rest.includes("`")) {
                    openChar = marker[0];
                    openLen = marker.length;
                    openOffset = pos;
                }
            } else if (marker[0] === openChar && marker.length >= openLen && /^[ \t]*\r?$/.test(rest)) {
                openChar = null;
                openLen = 0;
                openOffset = -1;
            }
        }
        if (nl === -1) break;
        pos = nl + 1;
    }
    return openChar ? { char: openChar, len: openLen, offset: openOffset } : null;
}

export function closeUnclosedFence(text, { dropTrailingFenceThreshold = 0 } = {}) {
    if (!text || typeof text !== "string") return text ?? "";
    const unclosed = findUnclosedFence(text);
    if (!unclosed) return text;
    if (dropTrailingFenceThreshold > 0 && unclosed.offset > dropTrailingFenceThreshold) {
        return unclosed.offset > 0 ? text.slice(0, unclosed.offset - 1) : "";
    }
    return `${text}\n${unclosed.char.repeat(unclosed.len)}`;
}

// Buffer.write stops before a partial UTF-8 sequence, even for non-BMP characters.
function utf8Prefix(raw, bytes) {
    if (bytes <= 0) return "";
    const buf = Buffer.allocUnsafe(bytes);
    return buf.toString("utf8", 0, buf.write(raw));
}

export function truncateFenceSafeBytes(text, maxBytes, { footer = "", minKeepLines = 0, reserveBytes = 4 } = {}) {
    const raw = String(text ?? "");
    if (!(maxBytes >= 1)) return "";
    if (raw.length <= maxBytes && Buffer.byteLength(raw) <= maxBytes) return raw;
    if (footer && Buffer.byteLength(footer) + 1 > maxBytes / 2) {
        footer = maxBytes >= 3 ? "…" : maxBytes === 2 ? "." : "";
    }
    const footerCost = footer ? Buffer.byteLength(footer) + 1 : 0;
    const budget = maxBytes - footerCost;
    const minCloseReserve = Math.max(0, reserveBytes);
    let prefix = utf8Prefix(raw, budget - Math.max(4, minCloseReserve));
    if (!prefix && budget > 0) {
        const plain = utf8Prefix(raw, budget);
        if (plain && !findUnclosedFence(plain)) prefix = plain;
    }
    if (!prefix) return footer ? truncateUtf8Bytes(footer, maxBytes, "") : utf8Prefix(raw, maxBytes);
    const lastBreak = prefix.lastIndexOf("\n");
    let body = prefix;
    if (lastBreak > 0) {
        const complete = prefix.slice(0, lastBreak);
        if (minKeepLines <= 1 || complete.split("\n", minKeepLines).length >= minKeepLines) body = complete;
    }
    if (!body) return footer ? truncateUtf8Bytes(footer, maxBytes, "") : "";
    let closed = closeUnclosedFence(body);
    if (Buffer.byteLength(closed) + footerCost > maxBytes) {
        const unclosed = findUnclosedFence(body);
        if (unclosed) {
            const stripped = unclosed.offset > 0 ? body.slice(0, unclosed.offset - 1) : "";
            if (stripped) closed = stripped;
        }
    }
    return closed + (footer ? "\n" + footer : "");
}

export function truncateUtf8Bytes(text, maxBytes, suffix = "…") {
    const raw = String(text ?? "");
    if (!(maxBytes >= 1)) return "";
    if (raw.length <= maxBytes && Buffer.byteLength(raw) <= maxBytes) return raw;
    if (Buffer.byteLength(suffix) > maxBytes) suffix = "";
    return utf8Prefix(raw, maxBytes - Buffer.byteLength(suffix)) + suffix;
}

/** Keeps complete leading lines within `maxBytes`, appending `"\n..."` when trimmed. */
export function trimOutputTailLines(text, maxBytes) {
    if (!text || maxBytes <= 0) return "";
    if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
    const lines = text.split("\n");
    const kept = [];
    let used = 0;
    const suffix = "\n...";
    const suffixBytes = Buffer.byteLength(suffix, "utf8");
    for (const ln of lines) {
        const add = Buffer.byteLength(ln, "utf8") + (kept.length > 0 ? 1 : 0);
        if (used + add + suffixBytes > maxBytes) break;
        kept.push(ln);
        used += add;
    }
    if (kept.length > 0) return `${kept.join("\n")}${suffix}`;
    return truncateUtf8Bytes(text, maxBytes, "...");
}

/** Default output limit of `plexer batch`. Hooks read it to avoid rewrites that would be cut. */
export const BATCH_MAX_BYTES = 8800;

/** Shares a byte limit across ordered blocks. Skip empty slots before joining with two newlines. */
export function poolTextBlocks(blocks, maxBytes, { footer = "…" } = {}) {
    if (!blocks.length) return [];
    const nonEmptyCount = blocks.reduce((acc, b) => acc + (b ? 1 : 0), 0);
    if (nonEmptyCount === 0) return blocks.map(() => "");
    let remaining = maxBytes - 2 * Math.max(0, nonEmptyCount - 1);
    // Over-budget blocks must shrink, so there's no need to scan their full UTF-8 length.
    const lengths = blocks.map((block) =>
        !block ? 0 : block.length > remaining ? Infinity : Buffer.byteLength(block),
    );
    if (lengths.reduce((sum, n) => sum + n, 0) <= remaining) return blocks;
    const sorted = lengths.filter((_, i) => Boolean(blocks[i])).sort((a, b) => a - b);
    let share = 0;
    for (let i = 0; i < sorted.length; i++) {
        share = Math.floor(remaining / (sorted.length - i));
        if (sorted[i] > share) break;
        remaining -= sorted[i];
    }
    if (share < 1) {
        const firstIdx = blocks.findIndex(Boolean);
        return blocks.map((_, i) => (i === firstIdx ? truncateUtf8Bytes(footer, maxBytes) : ""));
    }
    return blocks.map((block, i) =>
        !block || lengths[i] <= share ? block : truncateFenceSafeBytes(block, share, { footer, minKeepLines: 2 }),
    );
}
