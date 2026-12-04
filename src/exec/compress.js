/**
 * Deterministic shell output compressor & safe auto-wrap classifier (`src/exec/compress.js`).
 */
import { appendSpillHint, formatSpillHint, normalizeTerminalOutput } from './filters/ansi.js';
import { isTestRunnerCommand, filterTestOutput } from './filters/tests.js';
import { detectGitSubcommand, filterGitOutput } from './filters/git.js';
import { isLintOrBuildCommand, filterLintBuildOutput } from './filters/lint.js';
import { filterGenericOutput } from './filters/generic.js';

const ALREADY_BOUNDED_TAIL_RE = /\|\s*(?:tail\s+(?:-n\s*)?\+?(?:[1-9]|[1-7]\d)\b|head\s+(?:-n\s*)?(?:[1-9]|[1-7]\d)\b|wc\s+-[lwc]+\b|grep\s+-[a-zA-Z]*c\b|rg\s+--count\b)[^|]*$/;
const INTERACTIVE_CMD_RE = /^\s*(?:vim|nvim|vi|nano|less|more|man|ssh|top|htop|btop|watch|tmux|screen|psql|mysql|sqlite3)\b/i;
const MUTATING_OR_TRIVIAL_RE = /^\s*(?:rm|mv|cp|mkdir|rmdir|touch|chmod|chown|kill|pkill|sudo|su|pwd|which|type|true|false|export|unset|cd|git\s+(?:add|commit|push|pull|fetch|checkout|switch|merge|rebase|reset|stash\s+(?:push|pop|drop|apply)|tag|cherry-pick|clean))\b/i;
const ALREADY_PLEXER_RE = /^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)*)(?:env\s+(?:-[A-Za-z]+\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:npx\s+(?:--no-install\s+)?)?(?:node\s+\S*plexer\S*|(?:\S*\/)?plexer)\b/;
const BARE_REPL_RE = /^\s*(?:node|python3?|irb|lua|luau)\s*$/;

const AUTO_ELIGIBLE_RE = /(?:^|\s)(?:node\s+(?:--test|-e\b|\S+\.[cm]?js\b)|npm\s+(?:test|run|install|ci|audit)\b|pnpm\s+(?:test|run|install|build|lint)\b|yarn\s+(?:test|build|lint)\b|bun\s+test\b|npx\b|pytest\b|python3?\s+(?:-m\s+\S+|-c\b|\S+\.py\b)|vitest\b|jest\b|go\s+(?:test|build|vet)\b|cargo\s+(?:test|check|clippy|build)\b|tsc\b|eslint\b|biome\b|selene\b|stylua\b|luau-lsp\b|luau\b|lune\b|studio\s+run\b|ruff\b|mypy\b|make\b|cmake\b|mvn\b|gradle\b|dotnet\b|uv\b|poetry\b|docker\b|kubectl\b|terraform\b|git\s+(?:-C\s+\S+\s+)?(?:diff|log|show|blame)\b|gh\s+(?:pr|issue|run|api)\b|set\s+-[a-z]*e)/i;

const INTERACTIVE_INFRA_RE = /(?:^|\s)(?:docker\s+(?:exec|attach|login)\b|docker\s+run\b[^\n;|&]*(?:\s-(?:[a-zA-Z]*[it][a-zA-Z]*)|\s--(?:interactive|tty)\b)|kubectl\s+(?:[^\n;|&]*\s)?(?:exec|attach|edit|port-forward|proxy)\b|kubectl\s+run\b[^\n;|&]*(?:\s-(?:[a-zA-Z]*[it][a-zA-Z]*)|\s--(?:interactive|tty)\b)|terraform\s+(?:console|login)\b)/i;
const TERRAFORM_APPLY_RE = /(?:^|\s)terraform\s+(?:apply|destroy)\b/i;
const TERRAFORM_AUTO_APPROVE_RE = /(?:^|\s)--?auto-approve(?:\s|$)/i;
const BOUNDED_GIT_LOG_RE = /^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)(?:env\s+(?:-C\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?git\s+(?:-C\s+\S+\s+)?log\b/i;
const BOUNDED_GIT_DIFF_RE = /^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)(?:env\s+(?:-C\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?git\s+(?:-C\s+\S+\s+)?diff\b/i;

const CACHEABLE_READONLY_RE = /^\s*(?:env\s+(?:-C\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:git\s+(?:-C\s+\S+\s+)?(?:status|diff|log|show|branch)\b|npm\s+test\b|node\s+--test\b|pytest\b|python3?\s+-m\s+pytest\b|vitest\s+run\b|jest\b|go\s+test\b|cargo\s+(?:test|check|clippy)\b|tsc\s+--noEmit\b|eslint\b|selene\b|luau-lsp\b|ruff\s+check\b|mypy\b|ls\b|find\b)/i;
const CACHEABLE_FIND_RE = /^\s*(?:env\s+(?:-C\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?find\b/i;
const MUTATING_FIND_FLAG_RE = /(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)(?:\s|$)/;
const CACHEABLE_GIT_BRANCH_RE = /^\s*(?:env\s+(?:-C\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?git\s+(?:-C\s+\S+\s+)?branch(?:\s+(.*))?$/i;

const GIT_BRANCH_RO_BOOL_FLAGS = new Set([
    '-l', '--list', '-a', '--all', '-r', '--remotes', '--show-current',
    '-v', '-vv', '--verbose', '--no-abbrev', '--no-color', '--no-column',
    '-i', '--ignore-case',
]);
const GIT_BRANCH_RO_VALUE_FLAGS = new Set([
    '--contains', '--no-contains', '--merged', '--no-merged',
    '--points-at', '--format', '--sort', '--abbrev', '--color', '--column',
]);

function isBoundedSingleGitCommand(raw) {
    if (isCompoundShellCommand(raw)) return false;
    if (BOUNDED_GIT_LOG_RE.test(raw)) {
        return /(?:^|\s)(?:-n\s*\d+|--max-count(?:=|\s+)\d+|-\d+\b|--\s+\S)/.test(raw);
    }
    if (BOUNDED_GIT_DIFF_RE.test(raw)) {
        if (/(?:^|\s)(?:--stat|--shortstat|--numstat|--name-only|--name-status|--\s+\S)/.test(raw))
            return true;
        const afterDiff = raw.replace(BOUNDED_GIT_DIFF_RE, '').trim();
        if (!afterDiff) return false;
        const toks = afterDiff.split(/\s+/).filter((t) => t && !t.startsWith('-'));
        return toks.some((t) => /\.[A-Za-z0-9]{1,8}$/.test(t) || t.includes('/'));
    }
    return false;
}

function classifyGitBranchFlag(tok) {
    if (tok === '-l' || tok === '--list') return 'list';
    if (GIT_BRANCH_RO_BOOL_FLAGS.has(tok) || /^-[alrv]+$/.test(tok)) {
        return tok.includes('l') ? 'list' : 'bool';
    }
    const eq = tok.indexOf('=');
    const flagName = eq > 0 ? tok.slice(0, eq) : tok;
    if (GIT_BRANCH_RO_VALUE_FLAGS.has(flagName)) {
        return eq < 0 ? 'value_next' : 'value_inline';
    }
    return 'invalid';
}

function isReadOnlyGitBranch(raw) {
    const m = CACHEABLE_GIT_BRANCH_RE.exec(raw);
    if (!m) return true;
    const rest = (m[1] ?? '').trim();
    if (!rest) return true;
    const toks = rest.match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
    let hasListFlag = false;
    let expectOptionalRef = false;
    for (const tok of toks) {
        if (tok === '--') return hasListFlag;
        if (tok.startsWith('-')) {
            expectOptionalRef = false;
            const kind = classifyGitBranchFlag(tok);
            if (kind === 'invalid') return false;
            if (kind === 'list') hasListFlag = true;
            else if (kind === 'value_next') expectOptionalRef = true;
            continue;
        }
        if (expectOptionalRef) {
            expectOptionalRef = false;
            continue;
        }
        if (!hasListFlag) return false;
    }
    return true;
}

/**
 * Decide whether a shell command is safe and beneficial to auto-wrap in `plexer exec`.
 * Conservative by design: never wraps daemons, interactive apps, already-plexer commands,
 * explicitly tiny head/tail pipelines, fast search/listing commands, or trivial mutating commands.
 */
export function shouldAutoCompressCommand(cmd, opts = {}) {
    if (opts.isDaemon) return false;
    const raw = String(cmd ?? '').trim();
    if (!raw || raw.length < 3 || raw.length > 16000) return false;
    if (ALREADY_PLEXER_RE.test(raw)) return false;
    if (INTERACTIVE_CMD_RE.test(raw) || BARE_REPL_RE.test(raw)) return false;
    if (INTERACTIVE_INFRA_RE.test(raw)) return false;
    if (TERRAFORM_APPLY_RE.test(raw) && !TERRAFORM_AUTO_APPROVE_RE.test(raw)) return false;
    // Skip single-line trivial/mutating commands (allow multiline scripts that run tests/checks)
    if (!raw.includes('\n') && MUTATING_OR_TRIVIAL_RE.test(raw)) return false;
    if (ALREADY_BOUNDED_TAIL_RE.test(raw)) return false;
    if (isBoundedSingleGitCommand(raw)) return false;
    // Do not wrap backgrounded commands ending in single `&`
    if (/(?:^|[^&])&\s*$/.test(raw)) return false;
    return AUTO_ELIGIBLE_RE.test(raw);
}

/**
 * Strict allowlist for `plexerd` short-TTL mtime-keyed result caching across subagents/swarm.
 */
export function isCacheableReadOnlyCommand(cmd) {
    const raw = String(cmd ?? '').trim();
    if (!raw || raw.includes('\n') || /[|;&><`]|\$\(/.test(raw)) return false;
    if (/(?:^|\s)(?:--fix|--write|--update|-u|-w)(?:\s|$)/.test(raw)) return false;
    if (!CACHEABLE_READONLY_RE.test(raw)) return false;
    if (CACHEABLE_FIND_RE.test(raw) && MUTATING_FIND_FLAG_RE.test(raw)) return false;
    if (!isReadOnlyGitBranch(raw)) return false;
    return true;
}

const INLINE_SCRIPT_CMD_RE = /^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)(?:env\s+(?:-C\s+\S+\s+)*)?(?:node\s+(?:-e|--eval)\b|python3?\s+-c\b)/i;

function stripQuotedSegments(str) {
    return String(str || '').replace(/'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"/g, '""');
}

export function isCompoundShellCommand(cmd) {
    const raw = String(cmd || '');
    if (raw.includes('\n')) return true;
    const unquoted = stripQuotedSegments(raw);
    return /&&|\|\||[;|]/.test(unquoted);
}

function consumeQuotedOrEscaped(raw, i, quote) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (quote) {
        if (quote === '"' && ch === '\\' && i + 1 < raw.length) {
            return { text: ch + next, nextQuote: quote, advance: 1 };
        }
        return { text: ch, nextQuote: ch === quote ? null : quote, advance: 0 };
    }
    if (ch === "'" || ch === '"') {
        return { text: ch, nextQuote: ch, advance: 0 };
    }
    if (ch === '\\' && i + 1 < raw.length) {
        return { text: ch + next, nextQuote: null, advance: 1 };
    }
    return null;
}

function splitShellRespectingQuotes(input, separatorWidth, keepEmpty = false) {
    const raw = String(input || '');
    const parts = [];
    let cur = '';
    let quote = null;
    for (let i = 0; i < raw.length; i++) {
        const quoted = consumeQuotedOrEscaped(raw, i, quote);
        if (quoted) {
            cur += quoted.text;
            quote = quoted.nextQuote;
            i += quoted.advance;
            continue;
        }
        const sepWidth = separatorWidth(raw, i);
        if (sepWidth > 0) {
            const trimmed = cur.trim();
            if (keepEmpty || trimmed) parts.push(trimmed);
            cur = '';
            i += sepWidth - 1;
            continue;
        }
        cur += raw[i];
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
}

function compoundSeparatorWidth(raw, i) {
    const ch = raw[i];
    const next = raw[i + 1];
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) return 2;
    return ch === ';' || ch === '\n' ? 1 : 0;
}

function extractCompoundTailSegment(cmd) {
    const segments = splitShellRespectingQuotes(cmd, compoundSeparatorWidth, false);
    return segments.length > 0 ? segments[segments.length - 1] : '';
}

const TRANSPARENT_PIPE_STAGE_RE = /^\s*(?:tee|cat)\b/;

function splitUnquotedSinglePipes(segment) {
    return splitShellRespectingQuotes(
        segment,
        (raw, i) => (raw[i] === '|' && raw[i + 1] !== '|' && raw[i - 1] !== '|' ? 1 : 0),
        true,
    );
}

export function classifyExecFilterKind(cmd) {
    const raw = String(cmd || '');
    const tail = extractCompoundTailSegment(raw);
    if (!tail) return 'generic';
    const pipeStages = splitUnquotedSinglePipes(tail);
    let target = tail;
    if (pipeStages.length > 1) {
        // Preserve specialized filters across transparent pass-through pipes (e.g. `pytest ... | tee out.log`).
        const rest = pipeStages.slice(1);
        if (!rest.every((s) => TRANSPARENT_PIPE_STAGE_RE.test(s))) return 'generic';
        target = pipeStages[0];
    }
    if (!target) return 'generic';
    if (INLINE_SCRIPT_CMD_RE.test(target)) return 'generic';
    if (isTestRunnerCommand(target)) return 'tests';
    if (detectGitSubcommand(target)) return 'git';
    if (isLintOrBuildCommand(target)) return 'lint';
    return 'generic';
}

/**
 * Compress terminal output deterministically according to command type.
 * Guarantees compressed bytes <= raw bytes (never inflates output).
 */
export function compressCommandOutput(cmd, rawOutput, opts = {}) {
    const rawStr = String(rawOutput ?? '');
    const rawBytes = Buffer.byteLength(rawStr, 'utf8');
    if (rawBytes === 0) {
        return { text: '', kind: 'none', rawBytes: 0, compressedBytes: 0, truncated: false, filtered: false };
    }
    const maxBytes = Math.max(1500, Math.min(32000, Number(opts.maxBytes) || 6000));
    const exitCode = Number.isFinite(Number(opts.exitCode)) ? Number(opts.exitCode) : 0;
    const spillHint = opts.spillPath ? formatSpillHint(rawBytes, opts.spillPath) : '';

    const normalized = normalizeTerminalOutput(rawStr);
    const kind = classifyExecFilterKind(cmd);

    let res;
    if (kind === 'tests') {
        res = filterTestOutput(normalized, { exitCode, maxBytes, spillHint });
    } else if (kind === 'git') {
        res = filterGitOutput(cmd, normalized, { maxBytes, spillHint });
    } else if (kind === 'lint') {
        res = filterLintBuildOutput(normalized, { exitCode, maxBytes, spillHint });
    } else {
        res = filterGenericOutput(cmd, normalized, { maxBytes, spillHint });
    }

    let finalText = res.text;
    if (spillHint && res.truncated && !finalText.includes(spillHint)) {
        finalText = appendSpillHint(finalText, spillHint, maxBytes);
    }

    const compBytes = Buffer.byteLength(finalText, 'utf8');
    if (compBytes >= rawBytes) {
        const normBytes = Buffer.byteLength(normalized, 'utf8');
        return {
            text: normBytes < rawBytes ? normalized : rawStr,
            kind,
            rawBytes,
            compressedBytes: Math.min(rawBytes, normBytes),
            truncated: false,
            filtered: normBytes < rawBytes,
        };
    }
    return {
        text: finalText,
        kind,
        rawBytes,
        compressedBytes: compBytes,
        truncated: Boolean(res.truncated),
        filtered: Boolean(res.filtered),
    };
}
