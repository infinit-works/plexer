/**
 * Consolidated Plexer Hook Subsystem (`src/hooks/index.js`).
 *
 * Single canonical dispatcher and export hub unifying `engine/*`, `adapters/*`,
 * `session.js`, and `format.js` across Antigravity, Claude Code, Codex, Gemini,
 * and Cursor hosts.
 */
import { dispatchHostEvent, fallbackPayloadForEvent } from "./dispatch.js";
import { handleAgyPreTool } from "./adapters/agy.js";
import {
    handleClaudePostTool,
    handleClaudePreTool,
    handleClaudeTurn0,
    handleGeminiPostTool,
    handleGeminiPreTool,
    handleGeminiTurn0,
    handleHostPreTool,
} from "./adapters/claude.js";
import {
    handleCodexPostTool,
    handleCodexPreTool,
    handleCodexSessionStart,
    handleCodexStop,
    handleCodexTurn0,
} from "./adapters/codex.js";
import { handleCursorAfterFileEdit, handleCursorBeforeSubmit } from "./adapters/cursor.js";

export * from "./session.js";
export * from "./format.js";
export * from "./engine/drift-links.js";
export * from "./engine/exec-compress.js";
export * from "./engine/ast-guard.js";
export * from "./engine/pre-tool.js";
export * from "./engine/post-tool.js";
export * from "./engine/prompt.js";
export * from "./engine/agy-prompt.js";
export {
    dispatchHostEvent,
    fallbackPayloadForEvent,
    handleAgyPreTool,
    handleHostPreTool,
    handleClaudeTurn0,
    handleClaudePreTool,
    handleClaudePostTool,
    handleGeminiTurn0,
    handleGeminiPreTool,
    handleGeminiPostTool,
    handleCodexSessionStart,
    handleCodexTurn0,
    handleCodexPreTool,
    handleCodexPostTool,
    handleCodexStop,
    handleCursorBeforeSubmit,
    handleCursorAfterFileEdit,
};
