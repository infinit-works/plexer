import { existsSync } from 'node:fs';
import { evaluateAgyPreTool } from '../../agy/pre-tool.js';
import { pickRepoForTargetPath } from '../../agy/multi-workspace.js';
import { nearestPlexerRoot } from '../../graph/root.js';
import { contextDirFor } from '../../util/paths.js';
import { readStdin } from '../../util/state.js';
import { isFastGeminiModelProfile, isGeminiModelProfile } from './prompt/budget.js';
import { parseAgyTranscript } from './agy-transcript.js';
import {
    activeWorkspaceDirs, emitHookPayload, isEarlyIsolatedBenchCall, isIsolatedBenchDir,
    labelPrefixForRepo, loadAgyContext, readEngineSession, resolveHostProjectDir,
    resolveHostSessionId, resolveToolTargetPath, saveAgyContext, unquoteArg,
} from './agy-context.js';
import { handleAgyPostEdit, handleAgyPostTool, handleAgyStop, handleHostPostTool, handleHostStopHook } from './post-tool.js';

let turn0ModCache = null;
const loadTurn0Mod = async () => (turn0ModCache ??= await import('./turn0.js'));

function formatHostPreToolAllow(hostKind, updatedInput, additionalContext = null) {
    if (hostKind === 'gemini') {
        return {
            decision: 'allow',
            hookSpecificOutput: {
                hookEventName: 'BeforeTool',
                ...(updatedInput ? { tool_input: updatedInput } : {}),
                ...(additionalContext ? { additionalContext } : {}),
            },
        };
    }
    return {
        hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            ...(updatedInput ? { updatedInput } : {}),
            ...(additionalContext ? { additionalContext } : {}),
        },
    };
}

function formatHostPreToolDeny(hostKind, reason) {
    if (hostKind === 'gemini') {
        return { decision: 'deny', reason };
    }
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

function sanitizeAgyPreToolResult(result, agyState) {
    if (!result || typeof result !== 'object') return { decision: 'allow' };
    if (typeof result.additionalContext === 'string' && result.additionalContext.trim() && agyState && typeof agyState === 'object') {
        const adv = result.additionalContext.trim();
        if (!agyState.pendingAdvisory) {
            agyState.pendingAdvisory = adv;
        } else if (!agyState.pendingAdvisory.includes(adv) && agyState.pendingAdvisory.length < 1000) {
            agyState.pendingAdvisory = `${agyState.pendingAdvisory}\n${adv}`;
        }
    }
    const clean = { decision: result.decision || 'allow' };
    if (typeof result.reason === 'string' && result.reason) clean.reason = result.reason;
    if (Array.isArray(result.permissionOverrides) && result.permissionOverrides.length > 0) {
        clean.permissionOverrides = result.permissionOverrides;
    }
    if (result.overwrite && typeof result.overwrite === 'object' && Object.keys(result.overwrite).length > 0) {
        clean.overwrite = result.overwrite;
    }
    return clean;
}

export function handleAgyPreTool(input, opts = {}) {
    if (isEarlyIsolatedBenchCall(input, opts)) return emitHookPayload(`${JSON.stringify({ decision: 'allow' })}\n`, opts);
    const { sid, agyState, dir } = loadAgyContext(input, { ...opts, skipTranscriptParse: true });
    if (agyState?.turn0Delivered === 'pending' && input?.transcriptPath) {
        parseAgyTranscript(input.transcriptPath, agyState);
    }
    const workspaceDirs = activeWorkspaceDirs(input, agyState, dir, opts);
    const targetPath = resolveToolTargetPath(input);
    const targetRepo = pickRepoForTargetPath(targetPath, workspaceDirs, dir);
    if (isIsolatedBenchDir(dir, opts.envFlags) || isIsolatedBenchDir(targetRepo, opts.envFlags)) {
        return emitHookPayload(`${JSON.stringify({ decision: 'allow' })}\n`, opts);
    }
    const rawResult = evaluateAgyPreTool(input, {
        repoRoot: targetRepo,
        agyState,
        getGraph: opts.getGraph,
        relPrefix: labelPrefixForRepo(workspaceDirs, targetRepo),
        sessionId: sid,
        hostKind: 'agy',
        envFlags: opts.envFlags,
    });
    const result = sanitizeAgyPreToolResult(rawResult, agyState);
    saveAgyContext(sid, agyState, opts);
    return emitHookPayload(`${JSON.stringify(result)}\n`, opts);
}

export function handleHostPreTool(hostKind, input, opts = {}) {
    const rawDir = resolveHostProjectDir(input, opts.envFlags);
    const root = nearestPlexerRoot(rawDir)?.root ?? rawDir;
    if (isIsolatedBenchDir(root, opts.envFlags)) return emitHookPayload('{}\n', opts);
    const toolName = String(input?.tool_name ?? input?.toolName ?? input?.toolCall?.name ?? '').trim();
    const toolInput = input?.tool_input ?? input?.toolCall?.args ?? input?.args ?? {};
    const sid = resolveHostSessionId(input, opts.envFlags);

    if (!/^(?:Read|read_file|view_file|Bash|run_shell_command|shell|Grep|grep_search|Glob|find_by_name)$/i.test(toolName)) {
        return emitHookPayload('{}\n', opts);
    }
    const targetPath = unquoteArg(
        toolInput?.file_path ?? toolInput?.path ?? toolInput?.Path ?? toolInput?.SearchDirectory ?? toolInput?.SearchPath ?? '',
    );
    const targetRepo = targetPath ? (nearestPlexerRoot(targetPath)?.root ?? root) : root;
    if (isIsolatedBenchDir(targetRepo, opts.envFlags) || !existsSync(contextDirFor(targetRepo))) {
        return emitHookPayload('{}\n', opts);
    }

    const agyState = readEngineSession(sid, opts);
    const geminiProfile = isGeminiModelProfile(input, hostKind);
    const fastProfile = geminiProfile && isFastGeminiModelProfile(input);
    const result = evaluateAgyPreTool(
        { tool_name: toolName, tool_input: toolInput, conversationId: sid, modelName: input?.modelName ?? input?.model },
        { repoRoot: targetRepo, agyState, getGraph: opts.getGraph, sessionId: sid, hostKind, geminiProfile, fastProfile, envFlags: opts.envFlags },
    );
    saveAgyContext(sid, agyState, opts);

    if (result?.decision === 'deny') {
        return emitHookPayload(`${JSON.stringify(formatHostPreToolDeny(hostKind, result.reason))}\n`, opts);
    }
    const softHint = result?.additionalContext || null;
    if (!result?.overwrite) {
        if (softHint) {
            return emitHookPayload(`${JSON.stringify(formatHostPreToolAllow(hostKind, null, softHint))}\n`, opts);
        }
        return emitHookPayload('{}\n', opts);
    }
    if (/^(?:Bash|run_shell_command|shell)$/i.test(toolName)) {
        const rewrittenCmd = result.overwrite.CommandLine ?? result.overwrite.command;
        if (!rewrittenCmd || (Array.isArray(rewrittenCmd) && rewrittenCmd.length === 0)) {
            return softHint
                ? emitHookPayload(`${JSON.stringify(formatHostPreToolAllow(hostKind, null, softHint))}\n`, opts)
                : emitHookPayload('{}\n', opts);
        }
        return emitHookPayload(`${JSON.stringify(formatHostPreToolAllow(hostKind, { ...toolInput, command: rewrittenCmd }, softHint))}\n`, opts);
    }
    const startLine = result.overwrite.StartLine;
    const endLine = result.overwrite.EndLine;
    const limit = Math.max(1, endLine - startLine + 1);
    const updated = hostKind === 'gemini'
        ? { ...toolInput, start_line: startLine, end_line: endLine, offset: Math.max(0, startLine - 1), limit }
        : { ...toolInput, offset: startLine, limit };
    return emitHookPayload(`${JSON.stringify(formatHostPreToolAllow(hostKind, updated, softHint))}\n`, opts);
}

const EVENT_HANDLERS = {
    'agy-session-start': async (p, o) => (await loadTurn0Mod()).handleAgySessionStart(p, o),
    'agy-pre-invocation': async (p, o) => (await loadTurn0Mod()).handleAgyPreInvocation(p, o),
    'agy-pre-tool': (p, o) => handleAgyPreTool(p, o),
    'agy-post-tool': (p, o) => handleAgyPostTool(p, o),
    'agy-post-edit': (p, o) => handleAgyPostEdit(p, o),
    'agy-stop': (p, o) => handleAgyStop(p, o),
    'agy-post-cascade-response': (p, o) => handleAgyStop(p, o),
    'agy-pre-compress': async (p, o) => (await loadTurn0Mod()).handlePreCompactHook(p, o),
    'pre-compact': async (p, o) => (await loadTurn0Mod()).handlePreCompactHook(p, o),
    'session-start': async (p, o) => (await loadTurn0Mod()).handleSessionStartHook(p, o),
    'prompt': async (p, o) => (await loadTurn0Mod()).handleTurn0Hook('claude', p, o),
    'user-prompt-submit': async (p, o) => (await loadTurn0Mod()).handleTurn0Hook('claude', p, o),
    'pre-tool-use': (p, o) => handleHostPreTool('claude', p, o),
    'claude-pre-tool': (p, o) => handleHostPreTool('claude', p, o),
    'codex-pre-tool': (p, o) => handleHostPreTool('claude', p, o),
    'post-tool': (p, o) => handleHostPostTool('claude', p, o),
    'post-tool-use': (p, o) => handleHostPostTool('claude', p, o),
    'codex-post-tool': (p, o) => handleHostPostTool('claude', p, o),
    'post-edit': (p, o) => handleHostPostTool('claude', p, o),
    'post-edit-sync': (p, o) => handleHostPostTool('claude', p, o),
    'stop': (p, o) => handleHostStopHook(p, o),
    'gemini-before-agent': async (p, o) => (await loadTurn0Mod()).handleTurn0Hook('gemini', p, o),
    'gemini-before-tool': (p, o) => handleHostPreTool('gemini', p, o),
    'gemini-after-tool': (p, o) => handleHostPostTool('gemini', p, o),
    'cursor-before-submit': async (p, o) => (await loadTurn0Mod()).handleTurn0Hook('cursor', p, o),
    'cursor-after-file-edit': (p, o) => handleHostPostTool('cursor', p, o),
};

export function dispatchHostEvent(event, input = undefined, opts = {}) {
    const payload = input !== undefined && input !== null ? input : readStdin();
    try {
        const handler = EVENT_HANDLERS[event];
        if (!handler) return emitHookPayload('{}\n', opts);
        const res = handler(payload, opts);
        if (res && typeof res.then === 'function') {
            return res.catch(() => emitHookPayload('{}\n', opts));
        }
        return res;
    } catch {
        return emitHookPayload('{}\n', opts);
    }
}
