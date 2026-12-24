/**
 * Codex CLI host hook adapter (`src/hooks/adapters/codex.js`).
 */
import { handleHostPostTool } from '../engine/post-tool.js';
import { handleHostPreTool, handleTurn0Hook } from './claude.js';

export { handleSessionStartHook as handleCodexSessionStart } from './claude.js';
export const handleCodexTurn0 = (input, opts = {}) => handleTurn0Hook('codex', input, opts);
export const handleCodexPreTool = (input, opts = {}) => handleHostPreTool('codex', input, opts);
export const handleCodexPostTool = (input, opts = {}) => handleHostPostTool('codex', input, opts);
export { handleHostStopHook as handleCodexStop } from '../engine/post-tool.js';
