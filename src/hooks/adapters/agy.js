/** Hooks of Google Antigravity. */
import { pickRepoForTargetPath } from "../agy/workspace-paths.js";
import {
    activeWorkspaceDirs,
    emitHookPayload,
    hooksAreOff,
    loadAgyContext,
    resolveToolTargetPath,
    saveAgyContext,
} from "../agy-context.js";
import { parseAgyTranscript } from "../agy-transcript.js";
import { unquoteCommandLine } from "../agy/shell-rewrite.js";
import { checkSwarmEditCollision } from "../agy/swarm-sync.js";
import { drainPendingLspDiagnostics } from "../engine/lsp-delta.js";
import { isProvablyReadOnlyCommand, noteCommand } from "../engine/post-tool/changed-files.js";
import { appendPendingAdvisory } from "../engine/post-tool/edit-blast.js";
import { guardExistingPlexerCommands } from "../engine/pre-tool.js";
import { READ_TOOL_RE, SHELL_TOOL_RE } from "../tool-names.js";

const ALLOW = '{"decision":"allow"}\n';
const ENV_ASSIGN_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PLEXER_RO_GLOBAL_VAL_FLAGS = new Set(["--dir", "--session"]);
const PLEXER_RO_GLOBAL_BOOL_FLAGS = new Set([
    "--json",
    "--no-daemon",
    "--daemon",
    "--no-refresh",
    "--refresh",
    "--terse",
    "--no-terse",
]);
const READ_ONLY_BATCH_OPS = new Set([
    "read",
    "view",
    "grep",
    "explore",
    "callers",
    "callees",
    "impact",
    "blast",
    "map",
    "tree",
    "ls",
    "files",
    "overview",
    "diag",
    "diff",
    "status",
    "check",
]);
const BATCH_OP_MUTATING_FLAG_RE = /(?:^|\s)--(?:apply|fix|write|waive|unwaive|file|stdin)\b/i;
const UNIQ_VALUE_FLAGS = new Set(["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"]);

function extractRawShellCmd(cmdOrInput) {
    if (typeof cmdOrInput === "string") return cmdOrInput.trim();
    const args = cmdOrInput?.toolCall?.args ?? cmdOrInput?.tool_input ?? cmdOrInput?.args ?? {};
    const raw = args?.CommandLine ?? args?.command ?? args?.cmd ?? "";
    if (Array.isArray(raw)) {
        return raw.length === 3 && /^-[a-z]*c$/i.test(String(raw[1] ?? ""))
            ? String(raw[2] ?? "").trim()
            : raw.join(" ").trim();
    }
    return typeof raw === "string" ? raw.trim() : "";
}

function splitShellSegmentsSimple(cmd) {
    const segs = [];
    let tokens = [];
    let cur = "";
    let hasTok = false;
    let quote = null;
    const pushTok = () => {
        if (!hasTok) return;
        tokens.push(cur);
        cur = "";
        hasTok = false;
    };
    const pushSeg = () => {
        pushTok();
        if (tokens.length > 0) {
            segs.push(tokens);
            tokens = [];
        }
    };
    for (let i = 0; i < cmd.length; i++) {
        const ch = cmd[i];
        if (quote) {
            if (quote === '"' && ch === "\\" && i + 1 < cmd.length) {
                cur += cmd[++i];
                continue;
            }
            if (ch === quote) quote = null;
            else cur += ch;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            hasTok = true;
            continue;
        }
        if (ch === "\\" && i + 1 < cmd.length) {
            cur += cmd[++i];
            hasTok = true;
            continue;
        }
        if (ch === " " || ch === "\t") {
            pushTok();
            continue;
        }
        if (ch === ";" || ch === "|" || ch === "&") {
            pushSeg();
            if ((ch === "|" && cmd[i + 1] === "|") || (ch === "&" && cmd[i + 1] === "&")) i++;
            continue;
        }
        cur += ch;
        hasTok = true;
    }
    if (quote) return null;
    pushSeg();
    return segs;
}

function isReadOnlyBatchArgs(rest) {
    for (const arg of rest) {
        if (arg === "--stdin" || arg === "--file" || arg === "-f" || arg.startsWith("--file=")) return false;
        if (arg.startsWith("-")) continue;
        const trimmed = arg.trim();
        if (!trimmed || trimmed.startsWith("[") || trimmed.startsWith("{")) return false;
        for (const subOp of trimmed.split(";;")) {
            const s = subOp.trim();
            if (!s || BATCH_OP_MUTATING_FLAG_RE.test(s)) return false;
            const head = s.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
            if (!READ_ONLY_BATCH_OPS.has(head)) return false;
        }
    }
    return true;
}

function isStrictReadOnlySegment(tokens) {
    let idx = 0;
    while (idx < tokens.length && ENV_ASSIGN_TOKEN_RE.test(tokens[idx])) idx++;
    if (idx >= tokens.length) return false;
    const bin = tokens[idx];
    const args = tokens.slice(idx + 1);
    if (bin === "env") return args.length === 0;
    if (bin === "tree") return !args.some((a) => a === "-o" || a.startsWith("-o") || a.startsWith("--output"));
    if (bin === "uniq") {
        let pos = 0;
        let afterDashDash = false;
        for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (!afterDashDash && a === "--") {
                afterDashDash = true;
                continue;
            }
            if (!afterDashDash && a.startsWith("-") && a.length > 1) {
                if (UNIQ_VALUE_FLAGS.has(a)) i++;
                continue;
            }
            pos++;
            if (pos > 1) return false;
        }
        return true;
    }
    if (bin === "plexer") {
        let i = 0;
        while (i < args.length) {
            const a = args[i];
            if (PLEXER_RO_GLOBAL_VAL_FLAGS.has(a)) {
                i += 2;
                continue;
            }
            if (PLEXER_RO_GLOBAL_BOOL_FLAGS.has(a) || a.startsWith("--dir=") || a.startsWith("--session=")) {
                i += 1;
                continue;
            }
            break;
        }
        if (args[i] === "batch") return isReadOnlyBatchArgs(args.slice(i + 1));
    }
    return true;
}

function isStrictReadOnlyCommandForPreTool(cmdOrInput) {
    if (!isProvablyReadOnlyCommand(cmdOrInput)) return false;
    const cmdStr = extractRawShellCmd(cmdOrInput);
    if (!cmdStr) return false;
    const segs = splitShellSegmentsSimple(cmdStr);
    if (!segs?.length) return false;
    return segs.every((seg) => isStrictReadOnlySegment(seg));
}

export const handleAgyPreInvocation = async (...args) =>
    (await import("../engine/agy-prompt.js")).handleAgyPreInvocation(...args);
export const handleAgySessionStart = async (...args) =>
    (await import("../engine/agy-prompt.js")).handleAgySessionStart(...args);

/**
 * Antigravity PreToolUse leaves explicit reads, searches, and shell commands intact so hooks never clamp ranges,
 * hide test diagnostics behind wrappers, or trigger re-read loops. Only collect advisory context (LSP diagnostics
 * and swarm edit collisions), record shell commands for post-tool drift detection, and guard explicit `plexer` CLI
 * invocations when `plexer` is absent from PATH.
 */
export function handleAgyPreTool(input, opts = {}) {
    if (hooksAreOff(opts.envFlags)) return emitHookPayload(ALLOW, opts);
    const { sid, agyState, dir } = loadAgyContext(input, { ...opts, skipTranscriptParse: true });
    let dirty = Boolean(agyState?._dirtyTranscriptOffset);
    if (agyState?.turn0Delivered === "pending" && input?.transcriptPath) {
        parseAgyTranscript(input.transcriptPath, agyState);
        dirty = true;
    }
    const workspaceDirs = activeWorkspaceDirs(input, agyState, dir, opts);
    const targetPath = resolveToolTargetPath(input);
    const targetRepo = pickRepoForTargetPath(targetPath, workspaceDirs, dir);

    const toolName = String(input?.toolCall?.name ?? input?.tool_name ?? "").trim();
    const toolArgs = input?.toolCall?.args ?? input?.tool_input ?? {};

    let overwrite;
    try {
        const hadPendingLsp = Boolean(agyState?.pendingLspFiles?.length && opts.lspPool);
        const notes = hadPendingLsp ? drainPendingLspDiagnostics(agyState, { lspPool: opts.lspPool }) : [];
        if (hadPendingLsp) dirty = true;

        if (READ_TOOL_RE.test(toolName) && sid && targetRepo && agyState && agyState.isSwarmMember !== false) {
            const collision = targetPath
                ? checkSwarmEditCollision(sid, targetRepo, targetPath, agyState, { preTool: true })
                : null;
            if (collision) {
                notes.push(collision);
                dirty = true;
            }
        }
        if (notes.length && agyState && (agyState.pendingAdvisory?.length ?? 0) < 1000) {
            appendPendingAdvisory(agyState, notes.join("\n").trim());
            dirty = true;
        }

        if (SHELL_TOOL_RE.test(toolName)) {
            const cmd = unquoteCommandLine(toolArgs?.CommandLine ?? toolArgs?.command ?? toolArgs?.cmd);
            if (!isStrictReadOnlyCommandForPreTool(cmd ?? input)) {
                (opts.noteCommand ?? noteCommand)(targetRepo, sid, input);
            }
            if (process.platform !== "win32") {
                const guarded = cmd ? guardExistingPlexerCommands(cmd) : null;
                if (guarded) {
                    const field =
                        toolArgs?.CommandLine !== undefined || toolArgs?.command === undefined
                            ? "CommandLine"
                            : "command";
                    overwrite = { [field]: guarded };
                }
            }
        }
    } catch {
        return emitHookPayload(ALLOW, opts);
    }

    if (dirty || opts.sessionStore) saveAgyContext(sid, agyState, opts);
    return emitHookPayload(overwrite ? `${JSON.stringify({ decision: "allow", overwrite })}\n` : ALLOW, opts);
}
