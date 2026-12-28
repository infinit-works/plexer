/** Which commands the background process answers. Loaded by every command, so it imports nothing. */

/** Quick commands that only read. The C client (src/native/plexer-shim.c) has the same list. */
export const QUICK_COMMANDS = new Set([
    "read",
    "view",
    "explore",
    "callers",
    "callees",
    "impact",
    "grep",
    "map",
    "tree",
    "ls",
    "files",
    "overview",
    "blast",
    "diff",
    "batch",
    "_batch",
    "status",
    "check",
    "health",
    "diag",
]);
const isBatch = (argv) => argv[0] === "batch" || argv[0] === "_batch";

/** Deterministic zero-dependency 64-bit FNV-1a hex hash for auto-derived CLI session keys. */
function hashSessionSeed(seed) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    const text = String(seed ?? "");
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export const AUTO_SESSION_PREFIX = "cli-auto-";

export function sessionIdFrom(env = {}, cwd = null) {
    if (!env || env.PLEXER_NO_SESSION === "1") return null;
    const explicit =
        env.PLEXER_SESSION_ID ||
        env.ANTIGRAVITY_CONVERSATION_ID ||
        env.ANTIGRAVITY_TRAJECTORY_ID ||
        env.ANTIGRAVITY_ROOT_CONVERSATION_ID ||
        env.CLAUDE_CODE_SESSION_ID ||
        env.CLAUDE_SESSION_ID ||
        env.CODEX_THREAD_ID ||
        env.CODEX_SESSION_ID ||
        env.GEMINI_SESSION_ID ||
        env.GEMINI_CLI_SESSION_ID ||
        env.CURSOR_TRACE_ID ||
        env.CURSOR_SESSION_ID ||
        null;
    if (explicit) return explicit;
    if (env.PLEXER_DAEMON_SOCK) return `${AUTO_SESSION_PREFIX}${hashSessionSeed(`sock:${env.PLEXER_DAEMON_SOCK}`)}`;
    const termAnchor =
        env.TERM_SESSION_ID || env.WT_SESSION || env.TMUX_PANE || env.KITTY_WINDOW_ID || env.WEZTERM_PANE || "";
    const hostAnchor =
        env.ANTIGRAVITY_PROJECT_DIR ||
        env.ANTIGRAVITY_WORKSPACE_PATHS ||
        env.CLAUDE_PROJECT_DIR ||
        env.CODEX_PROJECT_DIR ||
        env.GEMINI_PROJECT_DIR ||
        env.CURSOR_PROJECT_DIR ||
        (env.ANTIGRAVITY_AGENT === "1" ? "antigravity" : "") ||
        (env.CLAUDECODE === "1" ? "claude" : "");
    const scope = cwd || env.PWD || "";
    if (termAnchor || hostAnchor) {
        return `${AUTO_SESSION_PREFIX}${hashSessionSeed(`${termAnchor || hostAnchor}\0${scope}`)}`;
    }
    if (cwd) {
        return `${AUTO_SESSION_PREFIX}${hashSessionSeed(`cwd:${env.HOME || ""}\0${cwd}`)}`;
    }
    return null;
}

/** `health` saves what it finds, unless it is told not to. */
export function isMutatingHealth(argv) {
    if (argv[0] !== "health") return false;
    const end = argv.indexOf("--"),
        args = argv.slice(1, end < 0 ? undefined : end);
    if (args.some((arg) => /^--(?:apply|save|import(?:=.*)?)$/s.test(arg))) return true;
    const verb = args.find((arg) => !arg.startsWith("-"));
    return !(args.includes("--stateless") || args.includes("--no-save") || verb === "trend" || verb === "next");
}

export function runsInDaemon(argv, env) {
    if (!QUICK_COMMANDS.has(argv[0]) || env.PLEXER_NO_DAEMON === "1" || env.PLEXER_DIR || isMutatingHealth(argv))
        return false;
    const end = argv.indexOf("--"),
        args = end < 0 ? argv : argv.slice(0, end);
    return !args.some((arg) => /^(?:--dir(?:=.*)?|--no-daemon|--help|-h)$/s.test(arg));
}

const BATCH_DAEMON_BYPASS_SUBS = new Set(["patch", "edit", "rename", "move", "refactor", "test", "exec", "health"]);
const BATCH_VALUE_FLAGS = new Set([
    "--max-bytes",
    "--max-lines",
    "--session",
    "--dir",
    "--read",
    "--view",
    "--grep",
    "--callers",
    "--blast",
    "--files",
]);
const BATCH_FLAG_OP_FLAGS = new Set(["--read", "--view", "--grep", "--callers", "--blast", "--files"]);

function isBatchFlagEquals(tok, set) {
    const eq = tok.indexOf("=");
    return eq > 0 && set.has(tok.slice(0, eq));
}

function batchSegmentBypassesDaemon(raw) {
    if (typeof raw !== "string") return false;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) return false;
    const parts = trimmed.split(/\s+/);
    const first = parts[0] === "plexer" ? parts[1] : parts[0];
    if (!first) return false;
    const colonIdx = first.indexOf(":");
    const op = colonIdx > 0 ? first.slice(0, colonIdx) : first;
    return BATCH_DAEMON_BYPASS_SUBS.has(op);
}

function batchCommandLineBypassesDaemon(raw) {
    if (typeof raw !== "string" || !raw) return false;
    let segStart = 0;
    let segBlank = true;
    let quote = null;
    for (let i = 0; i < raw.length; ) {
        const ch = raw[i];
        if (quote) {
            if (quote === '"' && ch === "\\" && i + 1 < raw.length) {
                i += 2;
                continue;
            }
            if (ch === quote) quote = null;
            i++;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            segBlank = false;
            i++;
            continue;
        }
        if (ch === "\\" && i + 1 < raw.length) {
            segBlank = false;
            i += 2;
            continue;
        }
        if (ch === "#" && segBlank) {
            while (i < raw.length && raw[i] !== "\n") i++;
            if (i < raw.length) i++;
            segStart = i;
            segBlank = true;
            continue;
        }
        if (ch === "\r" || ch === "\n") {
            if (batchSegmentBypassesDaemon(raw.slice(segStart, i))) return true;
            i++;
            segStart = i;
            segBlank = true;
            continue;
        }
        if (ch === ";" && raw[i + 1] === ";") {
            if (batchSegmentBypassesDaemon(raw.slice(segStart, i))) return true;
            i += 2;
            segStart = i;
            segBlank = true;
            continue;
        }
        if (!/\s/.test(ch)) segBlank = false;
        i++;
    }
    return segStart < raw.length && batchSegmentBypassesDaemon(raw.slice(segStart));
}

function batchJsonValueBypassesDaemon(val, expectCmd = false) {
    if (typeof val === "string") return expectCmd && batchCommandLineBypassesDaemon(val);
    if (Array.isArray(val)) return val.some((el) => batchJsonValueBypassesDaemon(el, true));
    if (val && typeof val === "object") {
        for (const [k, v] of Object.entries(val)) {
            if (batchJsonValueBypassesDaemon(v, k === "cmd" || k === "op" || k === "command" || k === "tool"))
                return true;
        }
    }
    return false;
}

function batchTextPayloadBypassesDaemon(raw) {
    if (typeof raw !== "string") return false;
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (
        !trimmed.includes(" ") &&
        !trimmed.includes("\n") &&
        !trimmed.startsWith("{") &&
        !trimmed.startsWith("[") &&
        /^[A-Za-z0-9_-]+=*$/.test(trimmed)
    ) {
        try {
            const decoded = Buffer.from(trimmed, "base64url").toString("utf8").trim();
            if (decoded.startsWith("{") || decoded.startsWith("[")) {
                const parsed = JSON.parse(decoded);
                if (parsed && typeof parsed === "object" && batchJsonValueBypassesDaemon(parsed)) return true;
            }
        } catch {
            /* not a base64url JSON payload */
        }
    }
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
            if (batchJsonValueBypassesDaemon(JSON.parse(trimmed))) return true;
            return false;
        } catch {
            if (
                /"(?:cmd|op|command|tool)"\s*:\s*"(?:[^"]*;;)?\s*(?:plexer\s+)?(?:patch|edit|rename|move|refactor|test|exec|health)(?:[^A-Za-z0-9_]|$)/.test(
                    trimmed,
                )
            )
                return true;
            return batchCommandLineBypassesDaemon(trimmed);
        }
    }
    return batchCommandLineBypassesDaemon(raw);
}

export function batchPayloadBypassesDaemon(argv, stdinText) {
    if (!isBatch(argv)) return false;
    const rest = argv.slice(1);
    let afterDd = false;
    for (let i = 0; i < rest.length; i++) {
        const tok = rest[i];
        if (!afterDd) {
            if (tok === "--") {
                afterDd = true;
                continue;
            }
            if (BATCH_VALUE_FLAGS.has(tok)) {
                i++;
                continue;
            }
            if (isBatchFlagEquals(tok, BATCH_VALUE_FLAGS)) continue;
            if (tok.startsWith("-")) continue;
        }
        if (batchTextPayloadBypassesDaemon(tok)) return true;
    }
    if (typeof stdinText === "string" && batchTextPayloadBypassesDaemon(stdinText)) return true;
    return false;
}

/** The C client (src/native/plexer-shim.c) waits as long. */
export function cliTimeoutMs(sub, env) {
    const custom = Number(env.PLEXER_CLI_RPC_TIMEOUT_MS);
    if (Number.isFinite(custom) && custom >= 50 && custom <= 120000) return Math.floor(custom);
    if (sub === "batch" || sub === "_batch") return 60000;
    return sub === "health" || sub === "diag" ? 30000 : 15000;
}

export function batchNeedsStdin(argv, stdinIsTerminal) {
    if (!isBatch(argv)) return false;
    const rest = argv.slice(1);
    let hasPositional = false,
        explicitStdin = false;
    for (let i = 0; i < rest.length; i++) {
        const tok = rest[i];
        if (tok === "--") {
            if (i + 1 < rest.length) hasPositional = true;
            break;
        }
        if (tok === "--stdin") {
            explicitStdin = true;
            continue;
        }
        if (BATCH_FLAG_OP_FLAGS.has(tok)) {
            hasPositional = true;
            i++;
            continue;
        }
        if (isBatchFlagEquals(tok, BATCH_FLAG_OP_FLAGS)) {
            hasPositional = true;
            continue;
        }
        if (BATCH_VALUE_FLAGS.has(tok)) {
            i++;
            continue;
        }
        if (isBatchFlagEquals(tok, BATCH_VALUE_FLAGS)) continue;
        if (tok.startsWith("-")) continue;
        hasPositional = true;
    }
    return explicitStdin || (!hasPositional && !stdinIsTerminal);
}
