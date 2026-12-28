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
import { noteCommand } from "../engine/post-tool/changed-files.js";
import { appendPendingAdvisory } from "../engine/post-tool/edit-blast.js";
import { guardExistingPlexerCommands } from "../engine/pre-tool.js";
import { READ_TOOL_RE, SHELL_TOOL_RE } from "../tool-names.js";

const ALLOW = '{"decision":"allow"}\n';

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
            noteCommand(targetRepo, sid, input);
            if (process.platform !== "win32") {
                const cmd = unquoteCommandLine(toolArgs?.CommandLine ?? toolArgs?.command ?? toolArgs?.cmd);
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
