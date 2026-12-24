/**
 * Hot-path hook event dispatcher (`src/hooks/dispatch.js`).
 */
import { readStdin } from '../util/state.js';
import { emitHookPayload } from './agy-context.js';
import { fallbackPayloadForEvent } from './tool-names.js';
import { handleAgyPreTool } from './adapters/agy.js';
import { handleHostPreTool } from './adapters/claude.js';
import { handleAgyPostEdit, handleAgyPostTool, handleAgyStop, handleHostPostTool, handleHostStopHook } from './engine/post-tool.js';

export { fallbackPayloadForEvent, handleAgyPreTool, handleHostPreTool };

let turn0ModPromise = null;
const loadTurn0 = () => (turn0ModPromise ??= import('./engine/turn0.js'));
const turn0 = (fn, ...extra) => (p, o) => loadTurn0().then((m) => m[fn](...extra, p, o));

const claudePre = (p, o) => handleHostPreTool('claude', p, o);
const claudePost = (p, o) => handleHostPostTool('claude', p, o);
const claudeTurn0 = turn0('handleTurn0Hook', 'claude');
const codexPre = (p, o) => handleHostPreTool('codex', p, o);
const codexPost = (p, o) => handleHostPostTool('codex', p, o);
const codexTurn0 = turn0('handleTurn0Hook', 'codex');

const EVENT_HANDLERS = {
    'agy-session-start': turn0('handleAgySessionStart'),
    'agy-pre-invocation': turn0('handleAgyPreInvocation'),
    'agy-pre-tool': handleAgyPreTool,
    'agy-post-tool': handleAgyPostTool,
    'agy-post-edit': handleAgyPostEdit,
    'agy-stop': handleAgyStop,
    'agy-post-cascade-response': handleAgyStop,
    'agy-pre-compress': turn0('handlePreCompactHook'),
    'pre-compact': turn0('handlePreCompactHook'),
    'session-start': turn0('handleSessionStartHook'),
    'prompt': claudeTurn0,
    'codex-prompt': codexTurn0,
    'user-prompt-submit': claudeTurn0,
    'pre-tool-use': claudePre,
    'claude-pre-tool': claudePre,
    'codex-pre-tool': codexPre,
    'post-tool': claudePost,
    'post-tool-use': claudePost,
    'codex-post-tool': codexPost,
    'codex-post-edit': codexPost,
    'post-edit': claudePost,
    'post-edit-sync': claudePost,
    'stop': handleHostStopHook,
    'codex-stop': handleHostStopHook,
    'gemini-before-agent': turn0('handleTurn0Hook', 'gemini'),
    'gemini-before-tool': (p, o) => handleHostPreTool('gemini', p, o),
    'gemini-after-tool': (p, o) => handleHostPostTool('gemini', p, o),
    'cursor-before-submit': turn0('handleTurn0Hook', 'cursor'),
    'cursor-after-file-edit': (p, o) => handleHostPostTool('cursor', p, o),
};

export function dispatchHostEvent(event, input = undefined, opts = {}) {
    const payload = input !== undefined && input !== null ? input : readStdin();
    try {
        const handler = EVENT_HANDLERS[event];
        if (!handler) return emitHookPayload(fallbackPayloadForEvent(event), opts);
        const res = handler(payload, opts);
        return res && typeof res.then === 'function' ? res.catch(() => emitHookPayload(fallbackPayloadForEvent(event), opts)) : res;
    } catch {
        return emitHookPayload(fallbackPayloadForEvent(event), opts);
    }
}
