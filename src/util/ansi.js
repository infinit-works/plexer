/**
 * Zero-dependency ANSI escape stripping utility (`src/util/ansi.js`).
 */
export const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;
export const stripAnsi = (text) => String(text ?? '').replace(ANSI_RE, '');
