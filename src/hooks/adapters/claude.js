/**
 * Claude Code & Gemini CLI host hook adapter (`src/hooks/adapters/claude.js`).
 */
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { nearestPlexerRoot } from "../../graph/root.js";
import { contextDirFor } from "../../util/paths.js";
import { resolveBudgetTier } from "../prompt/budget.js";
import {
    activeWorkspaceDirs,
    emitHookPayload,
    hooksAreOff,
    labelPrefixForRepo,
    readEngineSession,
    resolveHookMiddlewareCfg,
    resolveHostProjectDir,
    resolveHostSessionId,
    saveAgyContext,
    unquoteArg,
} from "../agy-context.js";
import { READ_TOOL_RE, SEARCH_TOOL_RE, SHELL_TOOL_RE } from "../tool-names.js";
import { checkSwarmEditCollision } from "../agy/swarm-sync.js";
import { drainPendingLspDiagnostics } from "../engine/lsp-delta.js";
import { evaluateAgyPreTool } from "../engine/pre-tool.js";
import { handleHostPostTool, handleHostStopHook } from "../engine/post-tool.js";

export { handleHostPostTool, handleHostStopHook };
const lazyPrompt =
    (fnName) =>
    async (...args) =>
        (await import("../engine/prompt.js"))[fnName](...args);
export const handleSessionStartHook = lazyPrompt("handleSessionStartHook");
export const handleTurn0Hook = lazyPrompt("handleTurn0Hook");

const isCodexPreToolPayload = (hostKind, input, opts) =>
    hostKind === "codex" ||
    Boolean(input?.turn_id && input?.session_id) ||
    Boolean(opts?.envFlags ? opts.envFlags.codexProjectDir : process.env.CODEX_PROJECT_DIR);

const fmtAllow = (hostKind, updatedInput, additionalContext = null) => {
    if (hostKind === "gemini") {
        return {
            decision: "allow",
            hookSpecificOutput: {
                hookEventName: "BeforeTool",
                ...(updatedInput ? { tool_input: updatedInput } : {}),
                ...(additionalContext ? { additionalContext } : {}),
            },
        };
    }
    return {
        hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            ...(updatedInput ? { updatedInput } : {}),
        },
        ...(additionalContext ? { systemMessage: additionalContext } : {}),
    };
};

/**
 * Claude Code reviews a tool call before hooks run, so changing or approving it here would bypass the user's
 * permission mode and void auto mode's review of parallel calls. Add context and leave the call alone.
 */
function claudePreToolContext({ toolName, toolInput, targetRepo, sid, agyState, opts }) {
    const notes =
        agyState.pendingLspFiles?.length && opts.lspPool
            ? drainPendingLspDiagnostics(agyState, { lspPool: opts.lspPool })
            : [];
    if (READ_TOOL_RE.test(toolName)) {
        const target = unquoteArg(toolInput?.file_path ?? toolInput?.path ?? "");
        const collision =
            target && sid && agyState.isSwarmMember !== false
                ? checkSwarmEditCollision(sid, targetRepo, target, agyState, { preTool: true })
                : null;
        if (collision) notes.push(collision);
    }
    return notes.join("\n");
}

export function handleHostPreTool(hostKind, input, opts = {}) {
    const rawDir = resolveHostProjectDir(input, opts.envFlags);
    const root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    const toolName = String(input?.tool_name ?? input?.toolName ?? input?.toolCall?.name ?? "").trim();
    if (
        hooksAreOff(opts.envFlags) ||
        !(READ_TOOL_RE.test(toolName) || SHELL_TOOL_RE.test(toolName) || SEARCH_TOOL_RE.test(toolName))
    ) {
        return emitHookPayload("{}\n", opts);
    }
    const toolInput = input?.tool_input ?? input?.toolCall?.args ?? input?.args ?? {};
    const shellWorkdir = unquoteArg(toolInput?.workdir ?? toolInput?.cwd ?? toolInput?.Cwd ?? "");
    const targetPath =
        unquoteArg(
            toolInput?.file_path ??
                toolInput?.path ??
                toolInput?.Path ??
                toolInput?.SearchDirectory ??
                toolInput?.SearchPath ??
                "",
        ) || shellWorkdir;
    const targetRepo = targetPath
        ? (nearestPlexerRoot(isAbsolute(targetPath) ? targetPath : resolve(root, targetPath))?.root ?? root)
        : root;
    if (hooksAreOff(opts.envFlags) || !existsSync(contextDirFor(targetRepo))) return emitHookPayload("{}\n", opts);
    const resolvedWorkdir = shellWorkdir
        ? isAbsolute(shellWorkdir)
            ? resolve(shellWorkdir)
            : resolve(rawDir, shellWorkdir)
        : null;
    const execCwd =
        resolvedWorkdir && existsSync(resolvedWorkdir)
            ? resolvedWorkdir
            : existsSync(rawDir)
              ? resolve(rawDir)
              : targetRepo;

    const sid = resolveHostSessionId(input, opts.envFlags);
    const agyState = readEngineSession(sid, opts);
    const isCodex = isCodexPreToolPayload(hostKind, input, opts);
    if (hostKind === "claude" && !isCodex) {
        const additionalContext = claudePreToolContext({ toolName, toolInput, targetRepo, sid, agyState, opts });
        if (!additionalContext) return emitHookPayload("{}\n", opts);
        saveAgyContext(sid, agyState, opts);
        return emitHookPayload(
            `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext } })}\n`,
            opts,
        );
    }
    const storedIndexed = Array.isArray(agyState?.workspaceIndexedDirs)
        ? agyState.workspaceIndexedDirs.filter((d) => d && !hooksAreOff(opts.envFlags) && existsSync(contextDirFor(d)))
        : [];
    const discoveredIndexed = activeWorkspaceDirs(input, agyState, targetRepo, opts).filter(
        (d) => !hooksAreOff(opts.envFlags) && existsSync(contextDirFor(d)),
    );
    const labelDirs = storedIndexed.some((d) => resolve(d) === resolve(targetRepo))
        ? storedIndexed
        : discoveredIndexed.some((d) => resolve(d) === resolve(targetRepo))
          ? discoveredIndexed
          : [targetRepo];
    const relPrefix = labelPrefixForRepo(labelDirs, targetRepo);
    const mwCfg = resolveHookMiddlewareCfg(targetRepo, opts);
    const budgetTier = resolveBudgetTier(input, { qualityProfile: mwCfg.qualityProfile });
    const result = evaluateAgyPreTool(
        {
            tool_name: toolName,
            tool_input: toolInput,
            conversationId: sid,
            modelName: input?.modelName ?? input?.model,
            effort: input?.effort,
        },
        {
            repoRoot: targetRepo,
            execCwd,
            relPrefix,
            agyState,
            getGraph: opts.getGraph,
            lspPool: opts.lspPool,
            sessionId: sid,
            hostKind,
            budgetTier,
            envFlags: opts.envFlags,
        },
    );
    saveAgyContext(sid, agyState, opts);

    if (result?.decision === "deny") {
        const deny =
            hostKind === "gemini"
                ? { decision: "deny", reason: result.reason }
                : {
                      hookSpecificOutput: {
                          hookEventName: "PreToolUse",
                          permissionDecision: "deny",
                          permissionDecisionReason: result.reason,
                      },
                  };
        return emitHookPayload(`${JSON.stringify(deny)}\n`, opts);
    }
    const softHint = result?.additionalContext || null;
    if (!result?.overwrite)
        return emitHookPayload(softHint ? `${JSON.stringify(fmtAllow(hostKind, null, softHint))}\n` : "{}\n", opts);
    if (SHELL_TOOL_RE.test(toolName)) {
        const rewrittenCmd = result.overwrite.CommandLine ?? result.overwrite.command;
        if (!rewrittenCmd || (Array.isArray(rewrittenCmd) && !rewrittenCmd.length)) {
            return emitHookPayload(softHint ? `${JSON.stringify(fmtAllow(hostKind, null, softHint))}\n` : "{}\n", opts);
        }
        const hasCmd = Object.prototype.hasOwnProperty.call(toolInput, "cmd");
        const hasCommand = Object.prototype.hasOwnProperty.call(toolInput, "command");
        let updatedShellInput;
        if (isCodex && typeof rewrittenCmd === "string") {
            // Codex CLI requires string field `command` inside PreToolUse updatedInput;
            // keep `cmd` synced whenever the incoming tool payload included `cmd`.
            updatedShellInput = { ...toolInput, command: rewrittenCmd, ...(hasCmd ? { cmd: rewrittenCmd } : {}) };
        } else {
            const cmdKey = hasCmd && !hasCommand ? "cmd" : "command";
            updatedShellInput = { ...toolInput, [cmdKey]: rewrittenCmd };
        }
        return emitHookPayload(`${JSON.stringify(fmtAllow(hostKind, updatedShellInput, softHint))}\n`, opts);
    }
    const { StartLine: startLine, EndLine: endLine } = result.overwrite;
    const limit = Math.max(1, endLine - startLine + 1);
    const updated =
        hostKind === "gemini"
            ? { ...toolInput, start_line: startLine, end_line: endLine, offset: Math.max(0, startLine - 1), limit }
            : { ...toolInput, offset: startLine, limit };
    return emitHookPayload(`${JSON.stringify(fmtAllow(hostKind, updated, softHint))}\n`, opts);
}

export const handleClaudeTurn0 = (input, opts = {}) => handleTurn0Hook("claude", input, opts);
export const handleClaudePreTool = (input, opts = {}) => handleHostPreTool("claude", input, opts);
export const handleClaudePostTool = (input, opts = {}) => handleHostPostTool("claude", input, opts);
export const handleGeminiTurn0 = (input, opts = {}) => handleTurn0Hook("gemini", input, opts);
export const handleGeminiPreTool = (input, opts = {}) => handleHostPreTool("gemini", input, opts);
export const handleGeminiPostTool = (input, opts = {}) => handleHostPostTool("gemini", input, opts);
