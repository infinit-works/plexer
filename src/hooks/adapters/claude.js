/**
 * Claude Code & Gemini CLI host hook adapter (`src/hooks/adapters/claude.js`).
 */
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { nearestPlexerRoot } from '../../graph/root.js';
import { contextDirFor } from '../../util/paths.js';
import { isFastGeminiModelProfile, isGeminiModelProfile } from '../prompt/budget.js';
import {
    activeWorkspaceDirs, emitHookPayload, isIsolatedBenchDir, labelPrefixForRepo, readEngineSession,
    resolveHostProjectDir, resolveHostSessionId, saveAgyContext, unquoteArg,
} from '../agy-context.js';
import { evaluateAgyPreTool } from '../engine/pre-tool.js';
import { handleHostPostTool, handleHostStopHook } from '../engine/post-tool.js';

export { handleHostPostTool, handleHostStopHook };
export const lazyTurn0 = (fnName) => async (...args) => (await import('../engine/turn0.js'))[fnName](...args);
export const handleSessionStartHook = lazyTurn0('handleSessionStartHook');
export const handleTurn0Hook = lazyTurn0('handleTurn0Hook');

const fmtAllow = (hostKind, updatedInput, additionalContext = null) => (hostKind === 'gemini'
    ? { decision: 'allow', hookSpecificOutput: { hookEventName: 'BeforeTool', ...(updatedInput ? { tool_input: updatedInput } : {}), ...(additionalContext ? { additionalContext } : {}) } }
    : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', ...(updatedInput ? { updatedInput } : {}), ...(additionalContext ? { additionalContext } : {}) } });

export function handleHostPreTool(hostKind, input, opts = {}) {
    const rawDir = resolveHostProjectDir(input, opts.envFlags);
    const root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    const toolName = String(input?.tool_name ?? input?.toolName ?? input?.toolCall?.name ?? '').trim();
    if (isIsolatedBenchDir(root, opts.envFlags) || !/^(?:Read|read_file|view_file|read|Bash|run_shell_command|shell|Grep|grep_search|Glob|find_by_name)$/i.test(toolName)) {
        return emitHookPayload('{}\n', opts);
    }
    const toolInput = input?.tool_input ?? input?.toolCall?.args ?? input?.args ?? {};
    const targetPath = unquoteArg(toolInput?.file_path ?? toolInput?.path ?? toolInput?.Path ?? toolInput?.SearchDirectory ?? toolInput?.SearchPath ?? '');
    const targetRepo = targetPath ? (nearestPlexerRoot(isAbsolute(targetPath) ? targetPath : resolve(root, targetPath))?.root ?? root) : root;
    if (isIsolatedBenchDir(targetRepo, opts.envFlags) || !existsSync(contextDirFor(targetRepo))) return emitHookPayload('{}\n', opts);

    const sid = resolveHostSessionId(input, opts.envFlags);
    const agyState = readEngineSession(sid, opts);
    const storedIndexed = Array.isArray(agyState?.workspaceIndexedDirs) ? agyState.workspaceIndexedDirs.filter((d) => d && !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d))) : [];
    const discoveredIndexed = activeWorkspaceDirs(input, agyState, targetRepo, opts).filter((d) => !isIsolatedBenchDir(d, opts.envFlags) && existsSync(contextDirFor(d)));
    const labelDirs = storedIndexed.some((d) => resolve(d) === resolve(targetRepo))
        ? storedIndexed
        : (discoveredIndexed.some((d) => resolve(d) === resolve(targetRepo)) ? discoveredIndexed : [targetRepo]);
    const relPrefix = labelPrefixForRepo(labelDirs, targetRepo);
    const geminiProfile = isGeminiModelProfile(input, hostKind);
    const result = evaluateAgyPreTool(
        { tool_name: toolName, tool_input: toolInput, conversationId: sid, modelName: input?.modelName ?? input?.model },
        { repoRoot: targetRepo, relPrefix, agyState, getGraph: opts.getGraph, lspPool: opts.lspPool, sessionId: sid, hostKind, geminiProfile, fastProfile: geminiProfile && isFastGeminiModelProfile(input), envFlags: opts.envFlags },
    );
    saveAgyContext(sid, agyState, opts);

    if (result?.decision === 'deny') {
        const deny = hostKind === 'gemini' ? { decision: 'deny', reason: result.reason }
            : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: result.reason } };
        return emitHookPayload(`${JSON.stringify(deny)}\n`, opts);
    }
    const softHint = result?.additionalContext || null;
    if (!result?.overwrite) return emitHookPayload(softHint ? `${JSON.stringify(fmtAllow(hostKind, null, softHint))}\n` : '{}\n', opts);
    if (/^(?:Bash|run_shell_command|shell)$/i.test(toolName)) {
        const rewrittenCmd = result.overwrite.CommandLine ?? result.overwrite.command;
        if (!rewrittenCmd || (Array.isArray(rewrittenCmd) && !rewrittenCmd.length)) {
            return emitHookPayload(softHint ? `${JSON.stringify(fmtAllow(hostKind, null, softHint))}\n` : '{}\n', opts);
        }
        return emitHookPayload(`${JSON.stringify(fmtAllow(hostKind, { ...toolInput, command: rewrittenCmd }, softHint))}\n`, opts);
    }
    const { StartLine: startLine, EndLine: endLine } = result.overwrite;
    const limit = Math.max(1, endLine - startLine + 1);
    const updated = hostKind === 'gemini' ? { ...toolInput, start_line: startLine, end_line: endLine, offset: Math.max(0, startLine - 1), limit } : { ...toolInput, offset: startLine, limit };
    return emitHookPayload(`${JSON.stringify(fmtAllow(hostKind, updated, softHint))}\n`, opts);
}

export const handleClaudeTurn0 = (input, opts = {}) => handleTurn0Hook('claude', input, opts);
export const handleClaudePreTool = (input, opts = {}) => handleHostPreTool('claude', input, opts);
export const handleClaudePostTool = (input, opts = {}) => handleHostPostTool('claude', input, opts);
export const handleGeminiTurn0 = (input, opts = {}) => handleTurn0Hook('gemini', input, opts);
export const handleGeminiPreTool = (input, opts = {}) => handleHostPreTool('gemini', input, opts);
export const handleGeminiPostTool = (input, opts = {}) => handleHostPostTool('gemini', input, opts);
