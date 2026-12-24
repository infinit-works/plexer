export const DEFAULT_PARSE_TIMEOUT_MS = 5000;

export function resolveParseTimeoutMs(env = process.env) {
    const raw = env?.PLEXER_PARSE_TIMEOUT_MS;
    if (raw == null || String(raw).trim() === "") return DEFAULT_PARSE_TIMEOUT_MS;
    const trimmed = String(raw).trim().toLowerCase();
    if (trimmed === "0" || trimmed === "off" || trimmed === "false") return 0;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_PARSE_TIMEOUT_MS;
    if (parsed === 0) return 0;
    return Math.max(1, Math.ceil(parsed));
}

export const formatParseTimeoutWarning = (rel, timeoutMs) => `${rel}: parse timed out after ${timeoutMs}ms (degraded to file node)`;

export function parseTreeWithTimeout(parser, source, chunkSize = 16384, timeoutMs = resolveParseTimeoutMs()) {
    const readChunk = (i) => source.slice(i, i + chunkSize);
    if (!(timeoutMs > 0)) return { tree: parser.parse(readChunk) ?? null, timedOut: false, timeoutMs: 0 };
    let timedOut = false;
    const deadline = Date.now() + timeoutMs;
    const tree = parser.parse(readChunk, null, { progressCallback: () => (Date.now() > deadline ? (timedOut = true) : false) });
    if (timedOut) { tree?.delete?.(); parser.reset?.(); return { tree: null, timedOut: true, timeoutMs }; }
    return { tree: tree ?? null, timedOut: false, timeoutMs };
}
