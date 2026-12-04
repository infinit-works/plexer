/**
 * Shared Tree-sitter WASM parse timeout guard (`progressCallback` + `parser.reset()`).
 * Prevents pathological or unsupported-syntax files from stalling `plexer build`.
 */

export const DEFAULT_PARSE_TIMEOUT_MS = 5000;
const DEFAULT_PARSE_CHUNK = 16384;

/** Resolve per-file Tree-sitter parse timeout in ms (`0` disables the deadline). */
export function resolveParseTimeoutMs(env = process.env) {
    const raw = env?.PLEXER_PARSE_TIMEOUT_MS;
    if (raw === undefined || raw === null || String(raw).trim() === "")
        return DEFAULT_PARSE_TIMEOUT_MS;
    const trimmed = String(raw).trim().toLowerCase();
    if (trimmed === "0" || trimmed === "off" || trimmed === "false")
        return 0;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0)
        return DEFAULT_PARSE_TIMEOUT_MS;
    return Math.max(1, Math.floor(parsed));
}

/** Standard non-fatal warning message recorded in `buildResult.errors` on parse timeout. */
export function formatParseTimeoutWarning(rel, timeoutMs) {
    return `${rel}: parse timed out after ${timeoutMs}ms (degraded to file node)`;
}

/**
 * Run `parser.parse(...)` with a wall-clock deadline via `web-tree-sitter`'s
 * `progressCallback`. Resets the parser when cancelled so subsequent files parse cleanly.
 */
export function parseTreeWithTimeout(parser, source, chunkSize = DEFAULT_PARSE_CHUNK, timeoutMs = resolveParseTimeoutMs()) {
    const readChunk = (i) => source.slice(i, i + chunkSize);
    if (!(timeoutMs > 0)) {
        const tree = parser.parse(readChunk);
        return { tree: tree ?? null, timedOut: false, timeoutMs: 0 };
    }
    let timedOut = false;
    const deadline = Date.now() + timeoutMs;
    const tree = parser.parse(readChunk, null, {
        progressCallback: () => {
            if (Date.now() > deadline) {
                timedOut = true;
                return true;
            }
            return false;
        },
    });
    if (timedOut) {
        tree?.delete?.();
        parser.reset?.();
        return { tree: null, timedOut: true, timeoutMs };
    }
    return { tree: tree ?? null, timedOut: false, timeoutMs };
}
