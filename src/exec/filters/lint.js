import { capHeadTailBytes, foldRepeatedLines } from './ansi.js';
import { stripLeadingCmdWrappers } from './tests.js';

const LINT_BUILD_RE = /^(?:tsc\b|eslint\b|biome\b|selene\b|stylua\b|luau-lsp\b|ruff\b|mypy\b|flake8\b|pylint\b|cargo\s+(?:check|clippy|build)\b|go\s+(?:build|vet)\b|npm\s+(?:install|ci|i|audit|run\s+(?:build|lint|typecheck|check))\b|pnpm\s+(?:install|build|lint)\b|pip\s+install\b)/i;
const BUILD_PROGRESS_RE = /^\s*(?:Compiling|Downloading|Downloaded|Fetching|Updating|Fresh|Locking|Installing|Collecting|Using cached|Requirement already satisfied|npm http|added \d+ packages|up to date|audited \d+ packages|found 0 vulnerabilities|\[\d+\/\d+\])\b/i;

export const isLintOrBuildCommand = (cmd) => LINT_BUILD_RE.test(stripLeadingCmdWrappers(cmd));

export function filterLintBuildOutput(normalized, { exitCode = 0, maxBytes = 6000, spillHint = '' } = {}) {
    const lines = normalized.split('\n');
    if (lines.length <= 20 && Buffer.byteLength(normalized, 'utf8') <= maxBytes) {
        return { text: normalized, truncated: false, filtered: false };
    }
    const kept = [];
    let dropped = 0;
    for (const line of lines) {
        if (BUILD_PROGRESS_RE.test(line)) dropped++;
        else kept.push(line);
    }
    const folded = foldRepeatedLines(kept, 3);
    if (exitCode === 0 && folded.length === 0) {
        return { text: `[plexer exec · build/lint OK · ${dropped} progress lines collapsed]\n${lines.slice(-3).join('\n')}`, truncated: true, filtered: true };
    }
    const header = dropped > 0 ? `[plexer exec · build/lint · ${dropped} progress/noise lines collapsed]\n` : '';
    const c = capHeadTailBytes(header + folded.join('\n'), maxBytes, spillHint);
    return { text: c.text, truncated: c.truncated || dropped > 0, filtered: dropped > 0 || c.truncated };
}
