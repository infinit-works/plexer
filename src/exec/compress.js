import {
    appendSpillHint,
    formatSpillHint,
    normalizeTerminalOutput,
    stripLeadingCmdWrappers,
    stripQuoted,
} from "./filters/ansi.js";
import {
    isTestRunnerCommand,
    filterFailingTestOutput,
    filterTestOutput,
    loadConfiguredTestRunners,
    matchesConfiguredTestRunner,
} from "./filters/tests.js";
import { detectGitSubcommand, filterGitOutput } from "./filters/git.js";
import { isLintOrBuildCommand, filterLintBuildOutput } from "./filters/lint.js";
import { filterGenericOutput } from "./filters/generic.js";

const ALREADY_BOUNDED_TAIL_RE =
    /\|\s*(?:tail\s+(?:-n\s*)?\+?(?:[1-9]\d?)\b|head\s+(?:-n\s*)?(?:[1-9]\d?)\b|wc\s+-[lwc]+\b|grep\s+-[a-zA-Z]*c\b|rg\s+--count\b)[^|]*$/;
const NOISY_PASSTHROUGH_PIPE_RE = /\s*\|\s*(?:cat|tail\s+(?:-n\s*)?\+?\d{3,}\b|head\s+(?:-n\s*)?\+?\d{3,}\b)\s*$/;
const INTERACTIVE_CMD_RE =
    /^\s*(?:vim|nvim|vi|nano|less|more|man|ssh|top|htop|btop|watch|tmux|screen|psql|mysql|sqlite3)\b/i;
const MUTATING_OR_TRIVIAL_RE =
    /^\s*(?:rm|mv|cp|mkdir|rmdir|touch|chmod|chown|kill|pkill|sudo|su|pwd|which|type|true|false|export|unset|cd|git\s+(?:add|commit|push|pull|fetch|checkout|switch|merge|rebase|reset|stash\s+(?:push|pop|drop|apply)|tag|cherry-pick|clean))\b/i;
const ALREADY_PLEXER_RE =
    /^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)*)(?:env\s+(?:-[A-Za-z]+\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:npx\s+(?:--no-install\s+)?)?(?:node\s+\S*plexer\S*|(?:\S*\/)?plexer)\b/;
const BARE_REPL_RE = /^\s*(?:node|python3?|irb|lua|luau)\s*$/;
const AUTO_ELIGIBLE_RE =
    /(?:^|\s)(?:node\s+--test\b|npm\s+(?:test|run|install|ci|audit|build|lint)\b|pnpm\s+(?:test|run|install|build|lint)\b|yarn\s+(?:test|build|lint)\b|bun\s+test\b|npx\s+(?:tsc|pyright|basedpyright|eslint|biome|vitest|jest|webpack|vite|next|rollup|esbuild|prettier|tsup|turbo|nx)\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest|mypy|pyright|basedpyright|ruff|flake8|pylint|pip|build)\b|vitest\b|jest\b|go\s+(?:test|build|vet)\b|cargo\s+(?:test|check|clippy|build)\b|tsc\b|(?:based)?pyright\b|eslint\b|biome\b|selene\b|luau-lsp\b|ruff\b|mypy\b|make\b|cmake\b|mvn\b|gradle\b|dotnet\b|uv\b|poetry\b|docker\s+(?:build|compose)\b|kubectl\b|terraform\b)/i;
const INTERACTIVE_INFRA_RE =
    /(?:^|\s)(?:docker\s+(?:exec|attach|login)\b|docker\s+run\b[^\n;|&]*(?:\s-(?:[a-zA-Z]*[it][a-zA-Z]*)|\s--(?:interactive|tty)\b)|kubectl\s+(?:[^\n;|&]*\s)?(?:exec|attach|edit|port-forward|proxy)\b|kubectl\s+run\b[^\n;|&]*(?:\s-(?:[a-zA-Z]*[it][a-zA-Z]*)|\s--(?:interactive|tty)\b)|terraform\s+(?:console|login)\b)/i;
const WATCH_OR_DEV_CMD_RE =
    /(?:^|\s)(?:--watch(?:All|-files)?\b|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|watch)(?:\s|$)|(?:npx\s+)?(?:next|nuxt|astro|remix|wrangler|svelte-kit|expo)\s+dev(?:\s|$)|(?:npx\s+)?(?:nodemon|tsx\s+watch)\b|docker(?:\s+|-)compose\b[^\n;|&]*\bup\b|docker\s+logs\b[^\n;|&]*(?:-f|--follow)\b|kubectl\s+logs\b[^\n;|&]*(?:-f|--follow)\b|tsc\b[^\n;|&]*\s-w(?:\s|$))/i;
const TERRAFORM_APPLY_RE = /(?:^|\s)terraform\s+(?:apply|destroy)\b/i;
const TERRAFORM_AUTO_APPROVE_RE = /(?:^|\s)--?auto-approve(?:\s|$)/i;
const ENV_PREFIX = String.raw`^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)(?:env\s+(?:-C\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?`;
const BOUNDED_GIT_LOG_RE = new RegExp(`${ENV_PREFIX}git\\s+(?:-C\\s+\\S+\\s+)?log\\b`, "i");
const BOUNDED_GIT_DIFF_RE = new RegExp(`${ENV_PREFIX}git\\s+(?:-C\\s+\\S+\\s+)?diff\\b`, "i");
const CACHEABLE_READONLY_RE =
    /^\s*(?:env\s+(?:-C\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:git\s+(?:-C\s+\S+\s+)?(?:status|diff|log|show|branch)\b|tsc\s+--noEmit\b|(?:based)?pyright\b|eslint\b|selene\b|luau-lsp\b|ruff\s+check\b|mypy\b|ls\b|find\b)/i;
const CACHEABLE_UNSAFE_FLAG_RE =
    /(?:^|\s)(?:--fix|--write|--update|-u|-w|-o|--output(?:=|\s|$)|--output-file(?:=|\s|$)|--out(?:Dir|File)(?:=|\s|$)|--emitDeclarationOnly|--tsBuildInfoFile|--ext-diff|--textconv|--exec(?:=|\s|$)|--upload-pack(?:=|\s|$)|-c(?:\s|$))/;
const CACHEABLE_FIND_RE = /^\s*(?:env\s+(?:-C\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?find\b/i;
const MUTATING_FIND_FLAG_RE = /(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)(?:\s|$)/;
const CACHEABLE_GIT_BRANCH_RE =
    /^\s*(?:env\s+(?:-C\s+\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?git\s+(?:-C\s+\S+\s+)?branch(?:\s+(.*))?$/i;
const INLINE_SCRIPT_CMD_RE = new RegExp(`${ENV_PREFIX}(?:node\\s+(?:-e|--eval)\\b|python3?\\s+-c\\b)`, "i");
const EXPLICIT_JSON_CMD_RE =
    /(?:^|\s)(?:--json\b|--json-lines\b|--format(?:=|\s+)jsonl?\b|--output(?:=|\s+)jsonl?\b|-o\s+jsonl?\b|-f\s+jsonl?\b|jq\b|--jq\b)/i;

const GIT_BRANCH_RO_BOOL_FLAGS = new Set([
    "-l",
    "--list",
    "-a",
    "--all",
    "-r",
    "--remotes",
    "--show-current",
    "-v",
    "-vv",
    "--verbose",
    "--no-abbrev",
    "--no-color",
    "--no-column",
    "-i",
    "--ignore-case",
]);
const GIT_BRANCH_RO_VALUE_FLAGS = new Set([
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
    "--format",
    "--sort",
    "--abbrev",
    "--color",
    "--column",
]);

const HEREDOC_SCAN_RE =
    /'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|\\.|(?:^|\s)#[^\n]*|(?<!<)<<(-?)(?!<)[ \t]*(?:(['"])([^'"\n]+)\2|\\?([^\s;|&<>()'"\\]+))/g;
const TOP_LEVEL_PIPE_SCAN_RE = /'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|\\.|(?:^|\s)#[^\n]*|\|\||(\|)/g;

function extractLineHeredocDelims(line) {
    const delims = [];
    HEREDOC_SCAN_RE.lastIndex = 0;
    let m;
    while ((m = HEREDOC_SCAN_RE.exec(line)) !== null) {
        const delim = m[3] || m[4];
        if (delim) delims.push({ delim, stripTabs: m[1] === "-" });
    }
    return delims;
}

function stripHeredocBodies(input) {
    const raw = String(input || "");
    if (!raw.includes("<<")) return raw;
    const out = [];
    const pending = [];
    for (const line of raw.split(/\r?\n/)) {
        if (pending.length > 0) {
            const { delim, stripTabs } = pending[0];
            if ((stripTabs ? line.replace(/^\t+/, "") : line) === delim) pending.shift();
            continue;
        }
        out.push(line);
        const delims = extractLineHeredocDelims(line);
        if (delims.length > 0) pending.push(...delims);
    }
    return out.join("\n");
}

function hasTopLevelPipe(input) {
    if (!input.includes("|")) return false;
    TOP_LEVEL_PIPE_SCAN_RE.lastIndex = 0;
    let m;
    while ((m = TOP_LEVEL_PIPE_SCAN_RE.exec(input)) !== null) {
        if (m[1]) return true;
    }
    return false;
}

export function isExplicitJsonCommand(cmd) {
    const raw = String(cmd ?? "");
    if (!raw) return false;
    return EXPLICIT_JSON_CMD_RE.test(stripQuoted(raw));
}

export function isCompoundShellCommand(cmd) {
    const raw = String(cmd || "");
    return raw.includes("\n") || /&&|\|\||[;|]/.test(stripQuoted(raw));
}

function isBoundedSingleGitCommand(raw) {
    if (isCompoundShellCommand(raw)) return false;
    if (BOUNDED_GIT_LOG_RE.test(raw)) return /(?:^|\s)(?:-n\s*\d+|--max-count(?:=|\s+)\d+|-\d+\b|--\s+\S)/.test(raw);
    if (!BOUNDED_GIT_DIFF_RE.test(raw)) return false;
    if (/(?:^|\s)(?:--stat|--shortstat|--numstat|--name-only|--name-status|--\s+\S)/.test(raw)) return true;
    const toks = raw
        .replace(BOUNDED_GIT_DIFF_RE, "")
        .trim()
        .split(/\s+/)
        .filter((t) => t && !t.startsWith("-"));
    return toks.some((t) => /\.[A-Za-z0-9]{1,8}$/.test(t) || t.includes("/"));
}

function isReadOnlyGitBranch(raw) {
    const m = CACHEABLE_GIT_BRANCH_RE.exec(raw);
    if (!m) return true;
    const rest = (m[1] ?? "").trim();
    if (!rest) return true;
    let hasList = false,
        expectRef = false;
    for (const tok of rest.match(/'[^']*'|"[^"]*"|\S+/g) ?? []) {
        if (tok === "--") return hasList;
        if (tok.startsWith("-")) {
            expectRef = false;
            if (tok === "-l" || tok === "--list") {
                hasList = true;
                continue;
            }
            if (GIT_BRANCH_RO_BOOL_FLAGS.has(tok) || /^-[alrv]+$/.test(tok)) {
                if (tok.includes("l")) hasList = true;
                continue;
            }
            const eq = tok.indexOf("=");
            const flag = eq > 0 ? tok.slice(0, eq) : tok;
            if (!GIT_BRANCH_RO_VALUE_FLAGS.has(flag)) return false;
            if (eq < 0) expectRef = true;
        } else if (expectRef) {
            expectRef = false;
        } else if (!hasList) {
            return false;
        }
    }
    return true;
}

function isWatchOrDevCommand(unquoted) {
    if (WATCH_OR_DEV_CMD_RE.test(unquoted)) return true;
    if (
        /(?:^|\s)(?:npx\s+(?:--no-install\s+)?)?vitest\b/i.test(unquoted) &&
        !/\bvitest\b[^\n;|&]*(?:\b(?:run|bench|typecheck|list|related)\b|--run\b)/i.test(unquoted)
    ) {
        return true;
    }
    return false;
}

export function shouldAutoCompressCommand(cmd, opts = {}) {
    if (opts.isDaemon) return false;
    const raw = String(cmd ?? "").trim();
    if (!raw || raw.length < 3 || raw.length > 16000) return false;
    if (ALREADY_PLEXER_RE.test(raw) || isExplicitJsonCommand(raw)) return false;
    const noHeredoc = stripHeredocBodies(raw);
    const firstLine = noHeredoc.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
    const unquoted = stripQuoted(noHeredoc);
    if (
        INTERACTIVE_CMD_RE.test(firstLine) ||
        BARE_REPL_RE.test(raw) ||
        INTERACTIVE_INFRA_RE.test(unquoted) ||
        isWatchOrDevCommand(unquoted)
    )
        return false;
    if (TERRAFORM_APPLY_RE.test(unquoted) && !TERRAFORM_AUTO_APPROVE_RE.test(unquoted)) return false;
    if (MUTATING_OR_TRIVIAL_RE.test(firstLine)) return false;
    const pipeCheckBase = NOISY_PASSTHROUGH_PIPE_RE.test(noHeredoc)
        ? noHeredoc.replace(NOISY_PASSTHROUGH_PIPE_RE, "")
        : noHeredoc;
    if (hasTopLevelPipe(pipeCheckBase)) return false;
    if (ALREADY_BOUNDED_TAIL_RE.test(raw) || isBoundedSingleGitCommand(raw) || /(?:^|[^&])&\s*$/.test(raw))
        return false;
    if (AUTO_ELIGIBLE_RE.test(unquoted)) return true;
    const runners =
        opts.extraTestRunners || opts.testRunners || opts.repoRoot
            ? loadConfiguredTestRunners(opts.repoRoot ?? null, opts)
            : [];
    return matchesConfiguredTestRunner(stripLeadingCmdWrappers(raw), runners);
}

export function isCacheableReadOnlyCommand(cmd) {
    const raw = String(cmd ?? "").trim();
    if (!raw || raw.includes("\n") || /[|;&><`]|\$\(/.test(raw)) return false;
    const unquoted = stripQuoted(raw);
    if (CACHEABLE_UNSAFE_FLAG_RE.test(unquoted)) return false;
    if (/(?:^|\s)git\s+(?:-C\s+\S+\s+)?(?:diff|log|show)\b/.test(unquoted) && /(?:^|\s)--output(?:\S*)/.test(unquoted))
        return false;
    if (!CACHEABLE_READONLY_RE.test(raw)) return false;
    if (CACHEABLE_FIND_RE.test(raw) && MUTATING_FIND_FLAG_RE.test(unquoted)) return false;
    return isReadOnlyGitBranch(raw);
}

function splitShellRespectingQuotes(input, sepWidth, keepEmpty = false) {
    const raw = String(input || "");
    const parts = [];
    let cur = "",
        quote = null;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (quote) {
            if (quote === '"' && ch === "\\" && i + 1 < raw.length) {
                cur += ch + raw[++i];
                continue;
            }
            cur += ch;
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            cur += ch;
            continue;
        }
        if (ch === "\\" && i + 1 < raw.length) {
            cur += ch + raw[++i];
            continue;
        }
        const w = sepWidth(raw, i);
        if (w > 0) {
            const t = cur.trim();
            if (keepEmpty || t) parts.push(t);
            cur = "";
            i += w - 1;
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
}

export function classifyExecFilterKind(cmd, opts = {}) {
    const segments = splitShellRespectingQuotes(cmd, (r, i) =>
        (r[i] === "&" && r[i + 1] === "&") || (r[i] === "|" && r[i + 1] === "|")
            ? 2
            : r[i] === ";" || r[i] === "\n"
              ? 1
              : 0,
    );
    const tail = segments[segments.length - 1] ?? "";
    if (!tail) return "generic";
    const pipes = splitShellRespectingQuotes(
        tail,
        (r, i) => (r[i] === "|" && r[i + 1] !== "|" && r[i - 1] !== "|" ? 1 : 0),
        true,
    );
    const target = pipes.length > 1 ? (pipes.slice(1).every((s) => /^\s*(?:tee|cat)\b/.test(s)) ? pipes[0] : "") : tail;
    if (!target || INLINE_SCRIPT_CMD_RE.test(target)) return "generic";
    if (isTestRunnerCommand(target, opts)) return "tests";
    if (detectGitSubcommand(target)) return "git";
    if (isLintOrBuildCommand(target)) return "lint";
    return "generic";
}

const FINAL_TAIL_LINES_ON_FAIL = 25;
export const FAILURE_BUDGET_FLOOR_BYTES = 12000;
export const AGY_FAILURE_BUDGET_FLOOR_BYTES = 9000;

const PASSING_BOILERPLATE_RE =
    /^(?:\s*(?:✔|✓|ok\s+\d+|ok\s+\S+\s+\d|PASS\b|---\s+PASS:|=== RUN\s+|test\s+\S+.*\.\.\.\s+ok\s*$|\+\s+PASS\b|\[PASS\]|PASSED\b|\S+::\S+\s+PASSED(?:\s+\[\s*\d+%\])?\s*$|▶\s+|npm\s+(?:notice|warn)|>\s+\S+@|\s*Compiling\s+\S+|\s*Downloading\s+\S+|\s*Fetching\s+\S+|\s*Updating\s+crates\.io|\.{3,}\s*$))/;
const SUMMARY_LINE_RE =
    /(?:^(?:ℹ|#)\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|^\s*(?:Test Files|Tests|Snapshots|Duration\b|Ran \d+ tests?|passed|failed|skipped|errors?|test result:|Executed\s+\d+|Summary:)|\b\d+\s+(?:passed|failed|passing|failing|skipped|tests?|errors?)\b|^OK\s*$|^FAILED\b|^FAILURES\b)/i;
const FAILURE_START_RE =
    /(?:^\s*(?:✖|✗|×|❌|FAIL\b|FAILED\b|ERROR\b|FATAL\b|---\s+FAIL:|===\s+FAIL|not ok\s+\d+|FAILURES\b|short test summary info|failing tests:|E\s{2,})|\b(?:AssertionError|SyntaxError|TypeError|ReferenceError|RangeError|URIError|EvalError|AggregateError|UnhandledPromiseRejection|Uncaught\s+\w*Error|Traceback\s*\(most recent call last\)|panic:|thread\s+'[^']+'\s+panicked|error\[E\d+\]|error\s+TS\d+:|fatal error:|BUILD FAILED|Compilation failed)\b|^\s*(?:Expected|Actual|Received)\s*:|\bexpect\s*\(|\bassert\.\w+\()/i;
const FAILURE_CONT_RE =
    /(?:^\s*(?:at\s+|File\s+"|[\^~]+|\||\d+\s*\||[+-]\s|>\s+\d+\s*\||expected\b|actual\b|received\b|operator\b|code\b|generatedMessage\b|diff:|note:|help:|caused by:|Caused by:|-->\s+\S+:\d+|\.\.\.\s+\d+\s+more|E\s+)|\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|rb|php|cs|swift|c|cc|cpp|h|hpp|luau?):\d+)/i;
const INTERNAL_NOISE_FRAME_RE =
    /^\s*at\s+(?:Test\.|Suite\.|node:internal\/|async\s+node:internal\/|process\.processTicksAndRejections|.*\((?:node:internal\/|internal\/))/;
const GENERIC_FAIL_BOILERPLATE_RE =
    /^\s*(?:Node\.js\s+v\d+\.\d+\.\d+\s*$|note:\s+run with `RUST_BACKTRACE=(?:1|full)`|For more information about (?:this error|an error), try `rustc --explain\b|Some errors have detailed explanations:\s*)/;

function isPassingBoilerplateLine(line) {
    const s = String(line ?? "");
    return Boolean(s.trim()) && !FAILURE_START_RE.test(s) && !SUMMARY_LINE_RE.test(s) && PASSING_BOILERPLATE_RE.test(s);
}

function extractFailureBlocks(lines, { tailLines = FINAL_TAIL_LINES_ON_FAIL } = {}) {
    const total = lines.length;
    const keepIdx = new Set();
    let inFailure = false,
        blankRun = 0,
        contRun = 0,
        droppedPasses = 0,
        droppedFrames = 0;
    for (let i = 0; i < total; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (FAILURE_START_RE.test(line)) {
            if (i > 0 && !isPassingBoilerplateLine(lines[i - 1]) && lines[i - 1].trim().length > 0) keepIdx.add(i - 1);
            inFailure = true;
            blankRun = 0;
            contRun = 0;
            keepIdx.add(i);
        } else if (SUMMARY_LINE_RE.test(line)) {
            keepIdx.add(i);
            blankRun = 0;
            contRun = 0;
        } else if (isPassingBoilerplateLine(line)) {
            inFailure = false;
            blankRun = 0;
            contRun = 0;
            droppedPasses++;
        } else if (inFailure) {
            if (INTERNAL_NOISE_FRAME_RE.test(line)) {
                droppedFrames++;
                continue;
            }
            if (trimmed.length === 0) {
                if (++blankRun <= 1) keepIdx.add(i);
                else inFailure = false;
                continue;
            }
            blankRun = 0;
            if (FAILURE_CONT_RE.test(line) || /^\s+/.test(line)) {
                contRun = 0;
                keepIdx.add(i);
            } else if (contRun < 3 && trimmed.length <= 240) {
                contRun++;
                keepIdx.add(i);
            } else inFailure = false;
        }
    }
    for (let i = Math.max(0, total - tailLines); i < total; i++)
        if (!isPassingBoilerplateLine(lines[i])) keepIdx.add(i);

    const sortedIdx = [...keepIdx].sort((a, b) => a - b);
    const out = [];
    let prev = -1,
        collapsedBetween = sortedIdx[0] > 0 ? sortedIdx[0] : 0;
    for (const idx of sortedIdx) {
        if (prev >= 0 && idx > prev + 1) collapsedBetween += idx - prev - 1;
        out.push(lines[idx]);
        prev = idx;
    }
    return {
        lines: out,
        collapsedLines: Math.max(droppedPasses, collapsedBetween),
        droppedFrames,
    };
}

function collapsePassingBoilerplate(lines) {
    const out = [];
    let collapsed = 0,
        prevLine = null,
        repeatCount = 0;
    const flush = () => {
        if (repeatCount > 2) {
            out.push(`… (${repeatCount - 2} repeated lines collapsed)`);
            collapsed += repeatCount - 2;
        }
        repeatCount = 0;
    };
    for (const line of lines) {
        if (isPassingBoilerplateLine(line)) {
            collapsed++;
            continue;
        }
        if (line === prevLine && line.trim().length > 0) {
            if (++repeatCount <= 2) out.push(line);
            continue;
        }
        flush();
        prevLine = line;
        out.push(line);
    }
    flush();
    return { lines: out, collapsed };
}

function fitFailureBodyToBudget(
    header,
    failureLines,
    maxBytes,
    spillHint,
    reserveHintBytes = 0,
    failureFloorBytes = FAILURE_BUDGET_FLOOR_BYTES,
) {
    const fullBody = `${header}${failureLines.join("\n")}`;
    const effectiveMax = Math.max(maxBytes, failureFloorBytes);
    const hintBytes = spillHint ? Buffer.byteLength(spillHint, "utf8") + 2 : reserveHintBytes;
    if (Buffer.byteLength(fullBody, "utf8") + hintBytes <= effectiveMax) return { text: fullBody, truncated: false };

    const tailCount = Math.min(FINAL_TAIL_LINES_ON_FAIL, failureLines.length);
    const tailSlice = failureLines.slice(-tailCount);
    const headPool = failureLines.slice(0, failureLines.length - tailCount);
    const headerBytes = Buffer.byteLength(header, "utf8");
    const tailMaxBytes = Math.max(256, effectiveMax - headerBytes - hintBytes);
    let tailText = tailSlice.join("\n");
    if (Buffer.byteLength(tailText, "utf8") > tailMaxBytes) {
        const keptTail = [];
        let tUsed = 0;
        for (let i = tailSlice.length - 1; i >= 0; i--) {
            const b = Buffer.byteLength(tailSlice[i], "utf8") + (keptTail.length > 0 ? 1 : 0);
            if (tUsed + b > tailMaxBytes && keptTail.length > 0) break;
            if (tUsed + b > tailMaxBytes) {
                const buf = Buffer.from(tailSlice[i], "utf8");
                keptTail.unshift(buf.subarray(Math.max(0, buf.length - tailMaxBytes)).toString("utf8"));
                break;
            }
            keptTail.unshift(tailSlice[i]);
            tUsed += b;
        }
        tailText = keptTail.join("\n");
    }
    const marker = "\n… [middle non-tail failure lines omitted] …\n";
    const headBudget = Math.max(
        0,
        effectiveMax -
            headerBytes -
            Buffer.byteLength(tailText, "utf8") -
            Buffer.byteLength(marker, "utf8") -
            hintBytes,
    );
    const headKept = [];
    let used = 0;
    for (const ln of headPool) {
        const b = Buffer.byteLength(ln, "utf8") + 1;
        if (used + b > headBudget) break;
        headKept.push(ln);
        used += b;
    }
    const body = headKept.length > 0 ? `${header}${headKept.join("\n")}${marker}${tailText}` : `${header}${tailText}`;
    return { text: spillHint ? appendSpillHint(body, spillHint, effectiveMax) : body, truncated: true };
}

function baseCompressCommandOutput(cmd, rawStr, rawBytes, normalized, kind, { exitCode, maxBytes, spillHint }) {
    const res =
        kind === "tests"
            ? filterTestOutput(normalized, { exitCode, maxBytes, spillHint })
            : kind === "git"
              ? filterGitOutput(cmd, normalized, { maxBytes, spillHint })
              : kind === "lint"
                ? filterLintBuildOutput(normalized, { exitCode, maxBytes, spillHint })
                : filterGenericOutput(cmd, normalized, { maxBytes, spillHint });

    let finalText = res.text;
    if (spillHint && res.truncated && !finalText.includes(spillHint))
        finalText = appendSpillHint(finalText, spillHint, maxBytes);
    const compBytes = Buffer.byteLength(finalText, "utf8");
    if (compBytes >= rawBytes) {
        const normBytes = Buffer.byteLength(normalized, "utf8");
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

export function compressExecOutput(cmd, rawOutput, opts = {}) {
    const rawStr = String(rawOutput ?? "");
    const rawBytes = Buffer.byteLength(rawStr, "utf8");
    if (rawBytes === 0)
        return { text: "", kind: "none", rawBytes: 0, compressedBytes: 0, truncated: false, filtered: false };
    if (isExplicitJsonCommand(cmd)) {
        return { text: rawStr, kind: "json", rawBytes, compressedBytes: rawBytes, truncated: false, filtered: false };
    }
    const exitCode = Number.isFinite(Number(opts.exitCode)) ? Number(opts.exitCode) : 0;
    const rawMax = Number(opts.maxBytes);
    const maxBytes = Number.isFinite(rawMax) && rawMax > 0 ? Math.max(200, Math.min(32000, rawMax)) : 6000;
    const rawFloor = Number(opts.failureBudgetFloorBytes);
    const failureFloorBytes = Number.isFinite(rawFloor) && rawFloor > 0 ? rawFloor : FAILURE_BUDGET_FLOOR_BYTES;
    const spillHint = opts.spillPath ? formatSpillHint(rawBytes, opts.spillPath) : "";
    const normalized = normalizeTerminalOutput(rawStr);
    const kind = classifyExecFilterKind(cmd, opts);

    if (exitCode !== 0 && kind === "tests") {
        const res = filterFailingTestOutput(
            normalized.split("\n"),
            exitCode,
            Math.max(maxBytes, failureFloorBytes),
            spillHint,
        );
        const compBytes = Buffer.byteLength(res.text, "utf8");
        if (compBytes < rawBytes) {
            return {
                text: res.text,
                kind,
                rawBytes,
                compressedBytes: compBytes,
                truncated: Boolean(res.truncated),
                filtered: Boolean(res.filtered),
            };
        }
        return { text: rawStr, kind, rawBytes, compressedBytes: rawBytes, truncated: false, filtered: false };
    }

    if (exitCode !== 0 && kind !== "lint" && kind !== "git") {
        const lines = normalized.split("\n");
        if (rawBytes <= maxBytes && lines.length <= 80) {
            const cleanedLines = lines.filter(
                (ln) => !INTERNAL_NOISE_FRAME_RE.test(ln) && !GENERIC_FAIL_BOILERPLATE_RE.test(ln),
            );
            const cleanedText = cleanedLines
                .join("\n")
                .replace(/\n{3,}/g, "\n\n")
                .trimEnd();
            const cleanedBytes = Buffer.byteLength(cleanedText, "utf8");
            if (cleanedLines.length < lines.length && cleanedText.length > 0 && cleanedBytes < rawBytes) {
                return {
                    text: cleanedText,
                    kind,
                    rawBytes,
                    compressedBytes: cleanedBytes,
                    truncated: false,
                    filtered: true,
                };
            }
            const normBytes = Buffer.byteLength(normalized, "utf8");
            return {
                text: normBytes <= rawBytes ? normalized : rawStr,
                kind,
                rawBytes,
                compressedBytes: Math.min(normBytes, rawBytes),
                truncated: false,
                filtered: normBytes < rawBytes,
            };
        }
        const extracted = extractFailureBlocks(lines, { tailLines: FINAL_TAIL_LINES_ON_FAIL });
        let failureLines = extracted.lines;
        if (failureLines.length === 0) {
            const rawTail = lines.slice(-Math.min(FINAL_TAIL_LINES_ON_FAIL, lines.length));
            const earlier = lines
                .slice(0, Math.max(0, lines.length - rawTail.length))
                .filter((ln) => ln.trim().length > 0 && !isPassingBoilerplateLine(ln));
            failureLines = earlier.length > 0 ? [...earlier.slice(-FINAL_TAIL_LINES_ON_FAIL), ...rawTail] : rawTail;
        }
        const meta = [];
        if (extracted.collapsedLines > 0) meta.push(`${extracted.collapsedLines} passing/boilerplate lines collapsed`);
        if (extracted.droppedFrames > 0) meta.push(`${extracted.droppedFrames} internal frames omitted`);
        const header = meta.length > 0 ? `[plexer exec · exit ${exitCode} · ${meta.join(", ")}]\n` : "";
        const fitted = fitFailureBodyToBudget(
            header,
            failureLines,
            maxBytes,
            spillHint,
            opts.reserveSpillHint ? 140 : 0,
            failureFloorBytes,
        );
        const compBytes = Buffer.byteLength(fitted.text, "utf8");
        if (compBytes >= rawBytes)
            return { text: rawStr, kind, rawBytes, compressedBytes: rawBytes, truncated: false, filtered: false };
        return {
            text: fitted.text,
            kind,
            rawBytes,
            compressedBytes: compBytes,
            truncated: Boolean(fitted.truncated || meta.length > 0),
            filtered: meta.length > 0 || fitted.truncated,
        };
    }

    const lines = kind === "generic" ? normalized.split("\n") : null;
    if (lines && lines.length > 40) {
        const collapsed = collapsePassingBoilerplate(lines);
        if (collapsed.collapsed > 0) {
            const body = `[plexer exec · exit 0 · ${collapsed.collapsed} lines collapsed]\n${collapsed.lines.join("\n")}`;
            const compBytes = Buffer.byteLength(body, "utf8");
            if (compBytes <= maxBytes && compBytes < rawBytes) {
                return { text: body, kind, rawBytes, compressedBytes: compBytes, truncated: false, filtered: true };
            }
        }
    }
    return baseCompressCommandOutput(cmd, rawStr, rawBytes, normalized, kind, { exitCode, maxBytes, spillHint });
}

export const compressCommandOutput = compressExecOutput;
