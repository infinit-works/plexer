/**
 * Claude Code & Gemini CLI host hook adapter (`src/hooks/adapters/claude.js`).
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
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

/** The indexed repositories that name the target, as earlier calls stored them or as this one finds them. */
function indexedReposAround(targetRepo, input, agyState, opts) {
    const isIndexed = (d) => existsSync(contextDirFor(d));
    const stored = Array.isArray(agyState.workspaceIndexedDirs)
        ? agyState.workspaceIndexedDirs.filter((d) => d && isIndexed(d))
        : [];
    const discovered = activeWorkspaceDirs(input, agyState, targetRepo, opts).filter(isIndexed);
    const hasTarget = (dirs) => dirs.some((d) => resolve(d) === resolve(targetRepo));
    return [stored, discovered].find(hasTarget) ?? [targetRepo];
}

function shellInputWith(toolInput, command, isCodex) {
    const hasCmd = Object.hasOwn(toolInput, "cmd");
    // Codex CLI requires string field `command` inside PreToolUse updatedInput;
    // keep `cmd` synced whenever the incoming tool payload included `cmd`.
    if (isCodex && typeof command === "string") return { ...toolInput, command, ...(hasCmd ? { cmd: command } : {}) };
    return { ...toolInput, [hasCmd && !Object.hasOwn(toolInput, "command") ? "cmd" : "command"]: command };
}

function readInputWith(toolInput, { StartLine: start, EndLine: end }, hostKind) {
    const limit = Math.max(1, end - start + 1);
    return hostKind === "gemini"
        ? { ...toolInput, start_line: start, end_line: end, offset: Math.max(0, start - 1), limit }
        : { ...toolInput, offset: start, limit };
}

const fmtDeny = (hostKind, reason) =>
    hostKind === "gemini"
        ? { decision: "deny", reason }
        : {
              hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "deny",
                  permissionDecisionReason: reason,
              },
          };

export function handleHostPreTool(hostKind, input, opts = {}) {
    const reply = (payload) => emitHookPayload(`${JSON.stringify(payload ?? {})}\n`, opts);
    const rawDir = resolveHostProjectDir(input, opts.envFlags);
    const { root } = nearestPlexerRoot(rawDir);
    const toolName = String(input?.tool_name ?? input?.toolName ?? input?.toolCall?.name ?? "").trim();
    if (hooksAreOff(opts.envFlags) || ![READ_TOOL_RE, SHELL_TOOL_RE, SEARCH_TOOL_RE].some((re) => re.test(toolName)))
        return reply();
    const toolInput = input?.tool_input ?? input?.toolCall?.args ?? input?.args ?? {};
    const shellWorkdir = unquoteArg(toolInput.workdir ?? toolInput.cwd ?? toolInput.Cwd ?? "");
    const targetPath =
        unquoteArg(
            toolInput.file_path ??
                toolInput.path ??
                toolInput.Path ??
                toolInput.SearchDirectory ??
                toolInput.SearchPath ??
                "",
        ) || shellWorkdir;
    const targetRepo = targetPath ? nearestPlexerRoot(resolve(root, targetPath)).root : root;
    if (!existsSync(contextDirFor(targetRepo))) return reply();
    const execCwd = [resolve(rawDir, shellWorkdir || "."), resolve(rawDir)].find((d) => existsSync(d)) ?? targetRepo;

    const sid = resolveHostSessionId(input, opts.envFlags);
    const agyState = readEngineSession(sid, opts);
    const isCodex = isCodexPreToolPayload(hostKind, input, opts);
    if (hostKind === "claude" && !isCodex) {
        const additionalContext = claudePreToolContext({ toolName, toolInput, targetRepo, sid, agyState, opts });
        if (!additionalContext) return reply();
        saveAgyContext(sid, agyState, opts);
        return reply({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext } });
    }
    const relPrefix = labelPrefixForRepo(indexedReposAround(targetRepo, input, agyState, opts), targetRepo);
    const { qualityProfile } = resolveHookMiddlewareCfg(targetRepo, opts);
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
            budgetTier: resolveBudgetTier(input, { qualityProfile }),
            envFlags: opts.envFlags,
        },
    );
    saveAgyContext(sid, agyState, opts);

    if (result?.decision === "deny") return reply(fmtDeny(hostKind, result.reason));
    const overwrite = result?.overwrite;
    let updatedInput = null;
    if (overwrite && SHELL_TOOL_RE.test(toolName)) {
        const command = overwrite.CommandLine ?? overwrite.command;
        if (command?.length) updatedInput = shellInputWith(toolInput, command, isCodex);
    } else if (overwrite) updatedInput = readInputWith(toolInput, overwrite, hostKind);
    const hint = result?.additionalContext || null;
    return reply(updatedInput || hint ? fmtAllow(hostKind, updatedInput, hint) : null);
}

export const handleClaudeTurn0 = (input, opts = {}) => handleTurn0Hook("claude", input, opts);
export const handleClaudePreTool = (input, opts = {}) => handleHostPreTool("claude", input, opts);
export const handleClaudePostTool = (input, opts = {}) => handleHostPostTool("claude", input, opts);
export const handleGeminiTurn0 = (input, opts = {}) => handleTurn0Hook("gemini", input, opts);
export const handleGeminiPreTool = (input, opts = {}) => handleHostPreTool("gemini", input, opts);
export const handleGeminiPostTool = (input, opts = {}) => handleHostPostTool("gemini", input, opts);
