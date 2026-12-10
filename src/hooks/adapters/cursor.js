/**
 * Cursor host hook adapter (`src/hooks/adapters/cursor.js`).
 */
import { handleHostPostTool } from '../engine/post-tool.js';
import { handleTurn0Hook } from './claude.js';

export const handleCursorBeforeSubmit = (input, opts = {}) => handleTurn0Hook('cursor', input, opts);
export const handleCursorAfterFileEdit = (input, opts = {}) => handleHostPostTool('cursor', input, opts);
