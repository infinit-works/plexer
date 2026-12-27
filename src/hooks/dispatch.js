/** Runs the handler of a hook event. Loads only what that event needs, because every event starts a new process. */
import { readStdin } from "../util/state.js";
import { emitHookPayload } from "./agy-context.js";
import { fallbackPayloadForEvent } from "./tool-names.js";
import { handleAgyPreTool } from "./adapters/agy.js";
import { handleHostPreTool } from "./adapters/claude.js";
import {
    handleAgyPostEdit,
    handleAgyPostTool,
    handleAgyStop,
    handleHostPostTool,
    handleHostStopHook,
} from "./engine/post-tool.js";

export { fallbackPayloadForEvent, handleAgyPreTool, handleHostPreTool };

const onPrompt =
    (fn, ...extra) =>
    (p, o) =>
        import("./engine/prompt.js").then((m) => m[fn](...extra, p, o));
const onAgyPrompt = (fn) => (p, o) => import("./engine/agy-prompt.js").then((m) => m[fn](p, o));

const claudePre = (p, o) => handleHostPreTool("claude", p, o);
const claudePost = (p, o) => handleHostPostTool("claude", p, o);
const claudeTurn0 = onPrompt("handleTurn0Hook", "claude");
const codexPre = (p, o) => handleHostPreTool("codex", p, o);
const codexPost = (p, o) => handleHostPostTool("codex", p, o);
const codexTurn0 = onPrompt("handleTurn0Hook", "codex");

const EVENT_HANDLERS = {
    "agy-session-start": onAgyPrompt("handleAgySessionStart"),
    "agy-pre-invocation": onAgyPrompt("handleAgyPreInvocation"),
    "agy-pre-tool": handleAgyPreTool,
    "agy-post-tool": handleAgyPostTool,
    "agy-post-edit": handleAgyPostEdit,
    "agy-stop": handleAgyStop,
    "agy-post-cascade-response": handleAgyStop,
    "agy-pre-compress": onPrompt("handlePreCompactHook"),
    "pre-compact": onPrompt("handlePreCompactHook"),
    "session-start": onPrompt("handleSessionStartHook"),
    prompt: claudeTurn0,
    "codex-prompt": codexTurn0,
    "user-prompt-submit": claudeTurn0,
    "pre-tool-use": claudePre,
    "claude-pre-tool": claudePre,
    "codex-pre-tool": codexPre,
    "post-tool": claudePost,
    "post-tool-use": claudePost,
    "codex-post-tool": codexPost,
    "codex-post-edit": codexPost,
    "post-edit": claudePost,
    "post-edit-sync": claudePost,
    stop: handleHostStopHook,
    "codex-stop": handleHostStopHook,
    "gemini-before-agent": onPrompt("handleTurn0Hook", "gemini"),
    "gemini-before-tool": (p, o) => handleHostPreTool("gemini", p, o),
    "gemini-after-tool": (p, o) => handleHostPostTool("gemini", p, o),
    "cursor-before-submit": onPrompt("handleTurn0Hook", "cursor"),
    "cursor-after-file-edit": (p, o) => handleHostPostTool("cursor", p, o),
};

export function dispatchHostEvent(event, input = undefined, opts = {}) {
    const payload = input !== undefined && input !== null ? input : readStdin();
    try {
        const handler = EVENT_HANDLERS[event];
        if (!handler) return emitHookPayload(fallbackPayloadForEvent(event), opts);
        const res = handler(payload, opts);
        return res && typeof res.then === "function"
            ? res.catch(() => emitHookPayload(fallbackPayloadForEvent(event), opts))
            : res;
    } catch {
        return emitHookPayload(fallbackPayloadForEvent(event), opts);
    }
}
