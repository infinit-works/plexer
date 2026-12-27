/**
 * Safe shell parsing, read/search/log rewriting, duplicate search/diff
 * deduplication, and Turn-6 pre-edit exploration gating shared across hosts.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadGraphCached } from "../../context/graph-store.js";
import { nearestPlexerRoot } from "../../graph/root.js";
import { compileSafeUserRegex, translatePosixBreToEre } from "../../search/user-regexp.js";
import { isFileLikeNode, tryRealpath, tryStatSync } from "../../util/fs.js";
import { contextDirFor, isLexicallyWithin } from "../../util/paths.js";
import { BATCH_MAX_BYTES } from "../../util/truncate.js";
import { promptDigest } from "../../util/session.js";
import {
    escapeRegExp,
    isOutsideRelativePath,
    normalizeRelFile,
    resolveSafeRepoFile,
    unquoteArg,
} from "../../util/spans.js";
import { NON_CODE_DOC_CONFIG_EXTS, SEARCH_TOOL_RE, SHELL_TOOL_RE } from "../tool-names.js";
import { detectInlineWriteIndexedFiles } from "./inline-write.js";

export const PKG_BIN_PLEXER = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "bin", "plexer.js");
const DEFAULT_SHELL_CAT_MAX_LINES = 220;
const LINE_NUMBER_BYTES = 6;
export const BINARY_OR_MEDIA_EXTS = new Set(
    ".png .jpg .jpeg .gif .webp .ico .bmp .tiff .pdf .mp3 .wav .ogg .mp4 .mov .webm .avi .wasm .zip .tar .gz .bz2 .xz .7z .bin .exe .so .dylib .dll .o .a .pyc .class .woff .woff2 .ttf .otf .eot .sqlite .db".split(
        " ",
    ),
);
const PLEXER_BATCHABLE_SUBCOMMANDS = new Set(
    "read view explore callers callees impact grep map blast batch diag diff".split(" "),
);
const DEDUP_SEARCH_SUBCOMMANDS = new Set(["grep", "callers", "callees", "map"]);
const IGNORED_SUBPATH_PARTS = new Set(["node_modules", ".git", ".agents", ".system_generated", ".gemini", "plexer"]);
const SAFE_IGNORED_EXCLUDE_DIRS = new Set(
    ".git node_modules __pycache__ plexer .plexer .venv venv dist build target .next .cache coverage .tox .mypy_cache .pytest_cache Packages DevPackages".split(
        " ",
    ),
);
const UNINDEXED_SEARCH_EXTS = new Set(
    ".json .jsonc .sh .bash .zsh .md .mdx .yaml .yml .toml .ini .cfg .conf .txt .csv .tsv .lock .xml .svg .html .htm .css .scss .less .sql .env .pbtxt .proto .dockerfile".split(
        " ",
    ),
);
const PY_INLINE_WRITE_RE =
    /(?:open\s*\([^)]*(?:,\s*['"][wa+]|\bmode\s*=\s*['"][wa+])|Path\s*\([^)]*\)\s*\.\s*write_(?:text|bytes)|\.write_(?:text|bytes)\s*\(|shutil\.(?:copy|move)|os\.replace\s*\()/;
const NODE_INLINE_WRITE_RE = /(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|renameSync)\s*\(/;
const SAFE_BRACE_PATH_TOKEN_RE =
    /^(?:~\/)?[A-Za-z0-9_./-]*\{[A-Za-z0-9_.-]+(?:,[A-Za-z0-9_.-]+){1,23}\}[A-Za-z0-9_./-]*$/;
const TRAILING_HARMLESS_OR_RE = /\s*\|\|\s*(?:true|:)\s*$/;
const AWK_LINE_RANGE_RE =
    /^(?:NR\s*>=\s*(\d+)\s*&&\s*NR\s*<=\s*(\d+)|NR\s*==\s*(\d+)\s*,\s*NR\s*==\s*(\d+))(?:\s*\{\s*print(?:\s+(?:NR(?:\s*,\s*|\s*["'][^"']{0,8}["']\s*))?\$0)?\s*;?\s*\})?$/;

let cachedPathEnv = null;
let cachedPlexerPathCheck = false;

const expandLeadingHomeTilde = (raw) => {
    const c = unquoteArg(raw ?? "");
    return c.startsWith("~/") ? join(homedir(), c.slice(2)) : c;
};
const isSafeLeadingTildeAt = (s, i) => s[i] === "~" && s[i + 1] === "/" && (i === 0 || /[\s=]/.test(s[i - 1]));

function isInsideSafeBraceTokenAt(s, i) {
    let start = i,
        end = i;
    while (start > 0 && !/[\s;|&<>'"]/.test(s[start - 1])) start--;
    while (end < s.length && !/[\s;|&<>'"]/.test(s[end])) end++;
    const tok = s.slice(start, end);
    return !tok.includes("..") && SAFE_BRACE_PATH_TOKEN_RE.test(tok);
}

function expandSafeBracePaths(rawPaths, maxTotal = 48) {
    if (!Array.isArray(rawPaths) || !rawPaths.length) return rawPaths ?? [];
    const out = [];
    for (const raw of rawPaths) {
        const clean = unquoteArg(raw ?? "");
        if (!clean.includes("{") && !clean.includes("}")) {
            out.push(raw);
        } else {
            if (clean.includes("..") || !SAFE_BRACE_PATH_TOKEN_RE.test(clean)) return null;
            const open = clean.indexOf("{"),
                close = clean.indexOf("}");
            for (const item of clean.slice(open + 1, close).split(","))
                out.push(`${clean.slice(0, open)}${item}${clean.slice(close + 1)}`);
        }
        if (out.length > maxTotal) return null;
    }
    return out;
}

export const isIgnoredRepoSubpath = (relNorm) =>
    isOutsideRelativePath(relNorm) || relNorm.split("/").some((p) => IGNORED_SUBPATH_PARTS.has(p));

export function readTextLinesSafe(absPath, maxStatBytes = 1024 * 1024) {
    let st, buf;
    try {
        st = statSync(absPath);
    } catch {
        return null;
    }
    if (!st.isFile() || !st.size || st.size > maxStatBytes || BINARY_OR_MEDIA_EXTS.has(extname(absPath).toLowerCase()))
        return null;
    try {
        buf = readFileSync(absPath);
    } catch {
        return null;
    }
    for (let i = 0, n = Math.min(buf.length, 4096); i < n; i++) if (buf[i] === 0) return null;
    const lines = buf.toString("utf8").split(/\r\n|\n/);
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    return { bytes: st.size, mtimeMs: st.mtimeMs, stat: st, lines };
}

function scanShellOutsideQuotes(raw, onUnquoted, { checkDquoteExpand = true } = {}) {
    const state = { cur: "", quote: null, abort: false };
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (state.quote) {
            if (state.quote === '"' && ch === "\\" && i + 1 < raw.length) {
                state.cur += ch + raw[++i];
                continue;
            }
            if (
                checkDquoteExpand &&
                state.quote === '"' &&
                (ch === "`" || (ch === "$" && raw[i + 1] !== undefined && /[A-Za-z_0-9@*#?$!({-]/.test(raw[i + 1])))
            )
                return null;
            if (ch === state.quote) state.quote = null;
            state.cur += ch;
            continue;
        }
        if (ch === "'" || ch === '"') {
            state.quote = ch;
            state.cur += ch;
            continue;
        }
        if (ch === "\\" && i + 1 < raw.length) {
            state.cur += ch + raw[++i];
            continue;
        }
        const nextIdx = onUnquoted(state, raw, i, ch);
        if (state.abort || nextIdx === -1) return null;
        if (typeof nextIdx === "number") i = nextIdx;
        else state.cur += ch;
    }
    return state.quote ? null : state.cur;
}

function splitShellSegments(cmd, mode = "strict") {
    if (typeof cmd !== "string" || !cmd.trim()) return null;
    if (mode === "explore" && cmd.includes("\n")) return null;
    const s = mode === "explore" ? cmd.trim().replace(TRAILING_HARMLESS_OR_RE, "").trim() : cmd.trim();
    if (!s) return null;
    const segments = [];
    let inner = 0;
    const tail = scanShellOutsideQuotes(
        s,
        (state, raw, i, ch) => {
            const next = raw[i + 1];
            if (mode === "strict" && /[|><`\n\r$(){}\~#]/.test(ch)) return -1;
            if (mode === "explore") {
                if ((ch === "|" && next === "|") || /[<`$()#]/.test(ch)) return -1;
                if ((ch === "{" || ch === "}") && !isInsideSafeBraceTokenAt(raw, i)) return -1;
                if (ch === "~" && !isSafeLeadingTildeAt(raw, i)) return -1;
            }
            if (mode === "loose" && ch === "#" && (i === 0 || /[\s;]/.test(raw[i - 1]))) {
                const end = raw.indexOf("\n", i);
                return (end < 0 ? raw.length : end) - 1;
            }
            if (mode === "loose" && (ch === "(" || ch === ")")) {
                // A subshell gets segments of its own for its brackets. Any other bracket, as in `$(...)`, stays in the
                // text.
                if (ch === "(" ? state.cur.trim() : inner) {
                    inner += ch === "(" ? 1 : -1;
                    return null;
                }
                if (state.cur.trim()) segments.push(state.cur.trim());
                segments.push(ch);
                state.cur = "";
                return i;
            }
            if ((ch === "&" && next === "&") || ch === ";" || (mode === "loose" && (ch === "|" || ch === "\n"))) {
                if (state.cur.trim()) segments.push(state.cur.trim());
                state.cur = "";
                return ch === "&" || (mode === "loose" && ch === "|" && next === "|") ? i + 1 : i;
            }
            if (ch === "&") {
                if (mode === "loose") return null;
                const is2To1 =
                    mode === "explore" &&
                    i >= 2 &&
                    raw[i - 2] === "2" &&
                    raw[i - 1] === ">" &&
                    (i === 2 || /[\s|;&]/.test(raw[i - 3])) &&
                    next === "1" &&
                    (i + 2 >= raw.length || /[\s|;&]/.test(raw[i + 2]));
                return is2To1 ? null : -1;
            }
            return null;
        },
        { checkDquoteExpand: mode !== "loose" },
    );
    if (tail === null) return null;
    if (tail.trim()) segments.push(tail.trim());
    return segments.length ? segments : mode === "strict" ? [] : null;
}

export const splitSafeChainedCommands = (cmd) => splitShellSegments(cmd, "strict");

export function tokenizeShellSegment(seg) {
    const tokens = [];
    let cur = "",
        hasTok = false,
        quote = null;
    for (let i = 0; i < seg.length; i++) {
        const ch = seg[i];
        if (quote) {
            if (quote === '"' && ch === "\\" && i + 1 < seg.length && /[$`"\\]/.test(seg[i + 1])) cur += seg[++i];
            else if (ch === quote) quote = null;
            else cur += ch;
        } else if (ch === "'" || ch === '"') {
            quote = ch;
            hasTok = true;
        } else if (ch === "\\" && i + 1 < seg.length) {
            cur += seg[++i];
            hasTok = true;
        } else if (/\s/.test(ch)) {
            if (hasTok) {
                tokens.push(cur);
                cur = "";
                hasTok = false;
            }
        } else {
            cur += ch;
            hasTok = true;
        }
    }
    if (quote) return null;
    if (hasTok) tokens.push(cur);
    return tokens;
}

function unwrapEnvCommandTokens(tokens) {
    if (!tokens || tokens[0] !== "env") return { envCwd: null, hasEnvVars: false, rest: tokens };
    let envCwd = null,
        hasEnvVars = false,
        i = 1;
    while (i < tokens.length) {
        if (tokens[i] === "-C" && i + 1 < tokens.length) {
            envCwd = tokens[i + 1];
            i += 2;
        } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) {
            hasEnvVars = true;
            i++;
        } else if (tokens[i].startsWith("-")) return null;
        else break;
    }
    return { envCwd, hasEnvVars, rest: tokens.slice(i) };
}

export function unquoteCommandLine(val) {
    if (typeof val !== "string" || !val.trim()) return null;
    const t = val.trim();
    if (t.startsWith('"') && t.endsWith('"')) {
        try {
            const p = JSON.parse(t);
            if (typeof p === "string") return p;
        } catch {
            /* ignore */
        }
    }
    return t;
}

export function hasPlexerOnPath() {
    const rawPath = String(process.env.PATH || "");
    if (cachedPathEnv === rawPath) return cachedPlexerPathCheck;
    const sep = process.platform === "win32" ? ";" : ":";
    const exts = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
    cachedPathEnv = rawPath;
    return (cachedPlexerPathCheck = rawPath
        .split(sep)
        .some((dir) => dir && exts.some((ext) => existsSync(join(dir, `plexer${ext}`)))));
}

export const quoteShellToken = (tok) =>
    /^[A-Za-z0-9_./:=+-]+$/.test(tok) ? tok : `'${String(tok).replace(/'/g, "'\\''")}'`;
export const resolvePlexerFallbackBin = () => `${quoteShellToken(process.execPath)} ${quoteShellToken(PKG_BIN_PLEXER)}`;
export const normalizeSessionId = (sid) =>
    typeof sid === "string" && sid.trim() && sid.trim() !== "default"
        ? sid.trim().replace(/[^A-Za-z0-9_.-]/g, "_")
        : "";
const formatPlexerEnvCmd = (repoDir, argv) => {
    const bin = !hasPlexerOnPath() && existsSync(PKG_BIN_PLEXER) ? resolvePlexerFallbackBin() : "plexer";
    return `env -C ${quoteShellToken(repoDir)} ${bin} ${argv.map(quoteShellToken).join(" ")}`;
};

export function parsePlexerCommandTokens(tokens, { allowAnySub = false, allowBatch = false } = {}) {
    const u = unwrapEnvCommandTokens(tokens);
    const cmd = u && !u.hasEnvVars ? u.rest : null;
    if (!cmd || cmd.length < 2) return null;
    let prefix = null,
        restStart = 1;
    if (cmd[0] === "plexer") prefix = "plexer";
    else if (cmd[0] === "npx" && cmd[1] === "plexer" && cmd.length >= 3) {
        prefix = "npx plexer";
        restStart = 2;
    } else if ((cmd[0] === "node" || cmd[0].endsWith("/node")) && /plexer\.js$/i.test(cmd[1]) && cmd.length >= 3) {
        prefix = `${quoteShellToken(cmd[0])} ${quoteShellToken(cmd[1])}`;
        restStart = 2;
    } else return null;
    const sub = cmd[restStart];
    if (
        !PLEXER_BATCHABLE_SUBCOMMANDS.has(sub) &&
        !(allowBatch && sub === "_batch") &&
        !(allowAnySub && /^(?:health|build|check|version)$/i.test(sub))
    )
        return null;
    return !allowAnySub && cmd.includes("--json") ? null : { prefix, envCwd: u.envCwd, argv: cmd.slice(restStart) };
}

export function isSyncFastPlexerCommand(cmd) {
    if (typeof cmd !== "string" || !/\bplexer(?:\.js)?\b/.test(cmd)) return false;
    const segs = splitSafeChainedCommands(cmd);
    const parsed =
        segs?.length === 1 ? parsePlexerCommandTokens(tokenizeShellSegment(segs[0]), { allowBatch: true }) : null;
    return Boolean(
        parsed?.argv?.[0] && (parsed.argv[0] === "_batch" || PLEXER_BATCHABLE_SUBCOMMANDS.has(parsed.argv[0])),
    );
}

function parseSedArgs(tokens, requireFile) {
    const files = [],
        scripts = [];
    let quiet = false;
    for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === "-n" || t === "--quiet" || t === "--silent") quiet = true;
        else if ((t === "-e" || t === "-ne" || t === "-en") && i + 1 < tokens.length) {
            if (t.includes("n")) quiet = true;
            scripts.push(tokens[++i]);
        } else if (t.startsWith("-ne") && t.length > 3) {
            quiet = true;
            scripts.push(t.slice(3));
        } else if (t.startsWith("-e") && t.length > 2) scripts.push(t.slice(2));
        else if (t.startsWith("-")) return null;
        else if (!scripts.length) scripts.push(t);
        else if (requireFile) files.push(t);
        else return null;
    }
    if (!quiet || !scripts.length || (requireFile && files.length !== 1)) return null;
    const sedRanges = [];
    for (const raw of scripts) {
        for (const rawPart of String(raw ?? "").split(";")) {
            const part = rawPart.trim();
            if (!part) continue;
            const m = /^(\d+)\s*(?:,\s*(\d+|\$))?\s*p$/.exec(part);
            if (!m) return null;
            const a = Number(m[1]),
                b = m[2] === "$" ? Infinity : m[2] ? Number(m[2]) : a;
            if (!Number.isFinite(a) || a < 1 || (!Number.isFinite(b) && m[2] !== "$") || b < a) return null;
            sedRanges.push([a, b]);
            if (sedRanges.length > 12) return null;
        }
    }
    return sedRanges.length ? { files, sedRanges } : null;
}

function clampSedRanges(ranges, total) {
    const out = [];
    for (const [a, b] of ranges) {
        if (a > total) return null;
        if (!Number.isFinite(b) && total - a + 1 > DEFAULT_SHELL_CAT_MAX_LINES) return null;
        out.push([a, Math.max(a, Number.isFinite(b) ? Math.min(total, b) : total)]);
    }
    return out.length ? out : null;
}

function parseHeadTailArgs(tokens, prog) {
    const files = [];
    let nVal = 10,
        plusStart = null;
    const assign = (raw) => {
        if (prog === "tail" && /^\+(\d+)$/.test(raw)) {
            plusStart = Number(raw.slice(1));
            return true;
        }
        if (/^\d+$/.test(raw)) {
            nVal = Number(raw);
            return true;
        }
        return false;
    };
    for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === "-n" && i + 1 < tokens.length) {
            if (!assign(tokens[++i])) return null;
        } else if (/^-n(\+?\d+)$/.test(t)) {
            if (!assign(t.slice(2))) return null;
        } else if (/^--lines=(\+?\d+)$/.test(t)) {
            if (!assign(t.slice(8))) return null;
        } else if (/^-(\d+)$/.test(t)) nVal = Number(t.slice(1));
        else if (t.startsWith("-")) return null;
        else files.push(t);
    }
    return nVal > 0 ? { files, nVal, plusStart } : null;
}

function stripHarmlessStderrRedirects(raw) {
    const out = scanShellOutsideQuotes(raw, (state, s, i, ch) => {
        if (ch === "2" && s[i + 1] === ">" && (i === 0 || /[\s|;&]/.test(s[i - 1]))) {
            const m = /^2>\s*(?:\/dev\/null|&1)(?=$|[\s|;&])/.exec(s.slice(i));
            if (!m) return -1;
            state.cur += " ";
            return i + m[0].length - 1;
        }
        if ((ch === "{" || ch === "}") && !isInsideSafeBraceTokenAt(s, i)) return -1;
        if (ch === "~" && !isSafeLeadingTildeAt(s, i)) return -1;
        return /[><`\n\r$()#&;]/.test(ch) ? -1 : null;
    });
    return out === null ? null : out.trim();
}

const SAFE_SORT_LONG = new Set(["--unique", "--reverse", "--ignore-case", "--version-sort", "--numeric-sort"]);
const SAFE_SORT_SHORT_RE = /^-[urfVn]+$/;

function isHarmlessSortStage(toks) {
    if (toks[0] !== "sort") return false;
    for (let i = 1; i < toks.length; i++) {
        const t = toks[i];
        if (!SAFE_SORT_LONG.has(t) && !SAFE_SORT_SHORT_RE.test(t)) return false;
    }
    return true;
}

function isHarmlessUniqStage(toks) {
    if (toks[0] !== "uniq") return false;
    for (let i = 1; i < toks.length; i++) {
        const t = toks[i];
        if (t !== "-i" && t !== "--ignore-case") return false;
    }
    return true;
}

function isHarmlessWcLinesStage(toks) {
    if (toks[0] !== "wc" || toks.length !== 2) return false;
    return toks[1] === "-l" || toks[1] === "--lines";
}

export function unwrapHarmlessShellTail(seg) {
    if (typeof seg !== "string" || !seg.trim()) return null;
    const pipeParts = [];
    const tail = scanShellOutsideQuotes(seg.trim().replace(TRAILING_HARMLESS_OR_RE, "").trim(), (state, s, i, ch) => {
        if (ch !== "|") return null;
        if (s[i + 1] === "|") return -1;
        pipeParts.push(state.cur.trim());
        state.cur = "";
        return i;
    });
    if (tail === null) return null;
    pipeParts.push(tail.trim());
    if (pipeParts.length > 4 || !pipeParts[0]) return null;
    const cleanedHead = stripHarmlessStderrRedirects(pipeParts[0]);
    if (!cleanedHead) return null;
    if (pipeParts.length === 1) return { cmd: cleanedHead, tailPipe: null };

    const stageToks = [];
    for (let idx = 1; idx < pipeParts.length; idx++) {
        const cleaned = stripHarmlessStderrRedirects(pipeParts[idx]);
        const toks = cleaned ? tokenizeShellSegment(cleaned) : null;
        if (!toks?.length) return null;
        stageToks.push(toks);
    }

    let headLines = null,
        tailLines = null,
        tailPlusStart = null,
        sedRanges = null,
        sorted = false,
        countLines = false;
    for (let idx = 0; idx < stageToks.length; idx++) {
        const toks = stageToks[idx];
        const isLast = idx === stageToks.length - 1;
        if (isHarmlessSortStage(toks) || isHarmlessUniqStage(toks)) {
            sorted = true;
            continue;
        }
        if (!isLast) return null;
        if (isHarmlessWcLinesStage(toks)) {
            countLines = true;
        } else if (toks[0] === "sed" && !sorted) {
            const p = parseSedArgs(toks, false);
            if (!p) return null;
            sedRanges = p.sedRanges;
        } else if (toks[0] === "head") {
            const ht = parseHeadTailArgs(toks, "head");
            if (!ht || ht.files.length) return null;
            headLines = ht.nVal;
        } else if (toks[0] === "tail" && !sorted) {
            const ht = parseHeadTailArgs(toks, "tail");
            if (!ht || ht.files.length) return null;
            tailLines = ht.plusStart === null ? ht.nVal : null;
            tailPlusStart = ht.plusStart;
        } else {
            return null;
        }
    }
    const tailPipe = {
        headLines,
        tailLines,
        tailPlusStart,
        ...(sedRanges ? { sedRanges } : {}),
        ...(sorted ? { sorted: true } : {}),
        ...(countLines ? { countLines: true } : {}),
    };
    return { cmd: cleanedHead, tailPipe };
}

export const resolveSafeCdTarget = (curExec, rawDir) => {
    if (!curExec) return null;
    const absCd = resolve(curExec, expandLeadingHomeTilde(rawDir));
    return isLexicallyWithin(curExec, absCd) || nearestPlexerRoot(absCd)?.root ? absCd : null;
};

function resolveLeadingCdAndExecTokens(cmd, repoRoot, { allowHarmlessTail = false } = {}) {
    const segments = splitShellSegments(cmd, allowHarmlessTail ? "explore" : "strict");
    if (!segments?.length || segments.length > 2) return null;
    let execRepo = repoRoot ? resolve(repoRoot) : null,
        mainSeg = segments[0];
    if (segments.length === 2) {
        const cdToks = tokenizeShellSegment(segments[0]);
        if (!cdToks || cdToks[0] !== "cd" || cdToks.length !== 2) return null;
        execRepo = resolveSafeCdTarget(execRepo, cdToks[1]);
        if (!execRepo) return null;
        mainSeg = segments[1];
    }
    let tailPipe = null;
    if (allowHarmlessTail) {
        const ut = unwrapHarmlessShellTail(mainSeg);
        if (!ut) return null;
        mainSeg = ut.cmd;
        tailPipe = ut.tailPipe;
    }
    const rawToks = tokenizeShellSegment(mainSeg);
    const u = rawToks?.length ? unwrapEnvCommandTokens(rawToks) : null;
    if (!u || u.hasEnvVars || !u.rest?.length) return null;
    if (u.envCwd) {
        if (!execRepo) return null;
        execRepo = resolve(execRepo, expandLeadingHomeTilde(u.envCwd));
    }
    return {
        execRepo,
        graphRepo: execRepo ? (nearestPlexerRoot(execRepo)?.root ?? execRepo) : null,
        tokens: u.rest,
        tailPipe,
    };
}

function resolvePathIndexedRepo(raw, execRepo) {
    const clean = expandLeadingHomeTilde(raw);
    if (!clean || clean === "-") return null;
    const base = clean.replace(/\/(?:\*\*\/)?\*\.[^/]+$/, "") || clean;
    if (/[*?[\]]/.test(base)) return null;
    const nearest = nearestPlexerRoot(resolve(execRepo, base))?.root;
    return nearest && existsSync(contextDirFor(nearest)) ? { repo: resolve(nearest), clean } : null;
}

function resolveSharedTargetGraphRepo(rawPaths, execRepo, defaultGraphRepo) {
    if (!rawPaths?.length) return defaultGraphRepo;
    let shared = null;
    for (const raw of rawPaths) {
        const hit = resolvePathIndexedRepo(raw, execRepo);
        if (!hit || (shared !== null && shared !== hit.repo)) return defaultGraphRepo;
        shared = hit.repo;
    }
    return shared ?? defaultGraphRepo;
}

const SLICE_PARSERS = {
    cat(tokens) {
        const files = [];
        for (let i = 1; i < tokens.length; i++) {
            const t = tokens[i];
            if (t === "--number" || t === "--number-nonblank" || /^-[nbu]+$/.test(t)) continue;
            if (t.startsWith("-")) return null;
            files.push(t);
        }
        if (!files.length || files.length > 5) return null;
        const cap = files.length === 1 ? DEFAULT_SHELL_CAT_MAX_LINES : 120;
        return { files, range: (total) => (total > cap ? null : [1, total]) };
    },
    nl(tokens) {
        const files = [];
        for (let i = 1; i < tokens.length; i++) {
            const t = tokens[i];
            if (/^-[bnvw]$/.test(t) && i + 1 < tokens.length) {
                const v = tokens[++i];
                if (!(t === "-b" ? /^[atn]$/.test(v) : t === "-n" ? /^(?:ln|rn|rz)$/.test(v) : /^\d+$/.test(v)))
                    return null;
            } else if (
                /^-(?:ba|bt|bn|nln|nrn|nrz)$/.test(t) ||
                t.startsWith("--body-numbering=") ||
                t.startsWith("--number-format=")
            )
                continue;
            else if (t.startsWith("-")) return null;
            else files.push(t);
        }
        return files.length === 1
            ? { files, range: (total) => (total > DEFAULT_SHELL_CAT_MAX_LINES ? null : [1, total]) }
            : null;
    },
    head(tokens) {
        const ht = parseHeadTailArgs(tokens, "head");
        return ht?.files.length === 1 ? { files: ht.files, range: (total) => [1, Math.min(total, ht.nVal)] } : null;
    },
    tail(tokens) {
        const ht = parseHeadTailArgs(tokens, "tail");
        if (ht?.files.length !== 1) return null;
        return {
            files: ht.files,
            range: (total) =>
                ht.plusStart !== null
                    ? ht.plusStart > total || total - Math.max(1, ht.plusStart) + 1 > DEFAULT_SHELL_CAT_MAX_LINES
                        ? null
                        : [Math.max(1, ht.plusStart), total]
                    : [Math.max(1, total - ht.nVal + 1), total],
        };
    },
    sed(tokens) {
        const p = parseSedArgs(tokens, true);
        return p ? { files: p.files, ranges: (total) => clampSedRanges(p.sedRanges, total) } : null;
    },
    awk(tokens) {
        if (tokens.length !== 3 || !tokens[2] || tokens[2].startsWith("-")) return null;
        const m = AWK_LINE_RANGE_RE.exec(String(tokens[1] ?? "").trim());
        if (!m || m[3] === "0") return null;
        const a = Math.max(1, Number(m[1] ?? m[3])),
            b = Number(m[2] ?? m[4]);
        return Number.isFinite(a) && Number.isFinite(b) && b >= a
            ? { files: [tokens[2]], range: (total) => (a > total ? null : [a, Math.min(total, b)]) }
            : null;
    },
};

function tryBuildFileSliceArgv(tokens, execRepo, graphRepo, tailPipe = null) {
    if (tailPipe?.sorted || tailPipe?.countLines) return null;
    const prog = tokens[0];
    const spec = SLICE_PARSERS[prog === "gawk" || prog === "mawk" ? "awk" : prog]?.(tokens);
    if (!spec) return null;
    const expandedFiles = expandSafeBracePaths(spec.files, 5);
    if (!expandedFiles?.length || (expandedFiles.length > 1 && tailPipe)) return null;
    const effRepo = resolveSharedTargetGraphRepo(expandedFiles, execRepo, graphRepo);
    if (!effRepo || !existsSync(contextDirFor(effRepo))) return null;
    const absEffRepo = resolve(effRepo);
    const realEffRepo = tryRealpath(absEffRepo);
    if (!realEffRepo) return null;
    const spans = [];
    let outputBytes = 0;
    for (const f of expandedFiles) {
        if (!f || /[*?[\]]/.test(f)) return null;
        const clean = expandLeadingHomeTilde(f);
        if (!clean || clean === "-") return null;
        const absFile = resolve(execRepo, clean),
            rel = normalizeRelFile(relative(absEffRepo, absFile));
        if (NON_CODE_DOC_CONFIG_EXTS.has(extname(absFile).toLowerCase())) return null;
        if (isIgnoredRepoSubpath(rel)) return null;
        const safe = resolveSafeRepoFile(absEffRepo, realEffRepo, rel, { maxBytes: 1024 * 1024 });
        if (!safe) return null;
        const loaded = readTextLinesSafe(safe.realFile);
        if (!loaded?.lines.length) return null;
        const total = loaded.lines.length;
        const addSpan = (s, e) => {
            spans.push(`${rel}:L${s}-L${e}`);
            outputBytes += Buffer.byteLength(loaded.lines.slice(s - 1, e).join("\n")) + (e - s + 1) * LINE_NUMBER_BYTES;
        };
        if (tailPipe?.sedRanges) {
            if (prog !== "cat" && prog !== "nl") return null;
            const b = clampSedRanges(tailPipe.sedRanges, total);
            if (!b) return null;
            for (const [s, e] of b) addSpan(s, e);
        } else if (spec.ranges) {
            const b = !tailPipe ? spec.ranges(total) : null;
            if (!b) return null;
            for (const [s, e] of b) addSpan(s, e);
        } else {
            let bounds = tailPipe && (prog === "cat" || prog === "nl") ? [1, total] : spec.range(total);
            if (bounds && tailPipe) {
                const [s, e] = bounds;
                if (tailPipe.headLines !== null) bounds = [s, Math.min(e, s + tailPipe.headLines - 1)];
                else if (prog !== "cat" && prog !== "nl") bounds = null;
                else if (tailPipe.tailPlusStart !== null) {
                    const ps = Math.max(1, tailPipe.tailPlusStart);
                    bounds = ps > total || total - ps + 1 > DEFAULT_SHELL_CAT_MAX_LINES ? null : [ps, total];
                } else if (tailPipe.tailLines !== null) bounds = [Math.max(1, total - tailPipe.tailLines + 1), total];
            }
            if (!bounds) return null;
            addSpan(bounds[0], bounds[1]);
        }
    }
    return spans.length ? { argv: ["read", ...spans], graphRepo: effRepo, outputBytes } : null;
}

function getIndexedPathLookup(graph) {
    if (!graph) return null;
    const nodeLen = graph.nodes?.length ?? 0;
    if (graph._indexedPathLookup?.nodeLen === nodeLen) return graph._indexedPathLookup;
    const files = new Set(),
        fileLike = new Set(),
        dirs = new Set(),
        dirSegments = new Set();
    const record = (raw, isFile, isLike) => {
        const norm = normalizeRelFile(raw);
        if (!norm) return;
        if (isLike) fileLike.add(norm);
        if (!isFile || files.has(norm)) return;
        files.add(norm);
        const segs = norm.split("/");
        for (let k = 0; k < segs.length - 1; k++) if (segs[k]) dirSegments.add(segs[k]);
        for (let d = norm, sl = d.lastIndexOf("/"); sl > 0; d = d.slice(0, sl), sl = d.lastIndexOf("/")) {
            const dir = d.slice(0, sl);
            if (dirs.has(dir)) break;
            dirs.add(dir);
        }
    };
    if (graph._nodesByPath) {
        for (const [p, list] of graph._nodesByPath)
            if (Array.isArray(list))
                record(
                    p,
                    list.some((n) => n.kind === "file"),
                    list.some(isFileLikeNode),
                );
    } else {
        for (const n of graph.nodes ?? []) if (n?.path) record(n.path, n.kind === "file", isFileLikeNode(n));
    }
    const lookup = { nodeLen, files, fileLike, dirs, dirSegments };
    Object.defineProperty(graph, "_indexedPathLookup", {
        value: lookup,
        enumerable: false,
        configurable: true,
        writable: true,
    });
    return lookup;
}

const pathHasIndexedMatches = (graph, rel) => {
    const lk = getIndexedPathLookup(graph);
    if (!lk?.files.size) return false;
    if (!rel || rel === ".") return true;
    const n = normalizeRelFile(rel);
    return lk.files.has(n) || lk.dirs.has(n);
};

const GREP_SHORT_FIELDS = {
    i: "ignoreCase",
    S: "smartCase",
    F: "fixed",
    E: "extended",
    w: "wordRegexp",
    l: "filesWithMatches",
    c: "countOnly",
    r: "recursive",
    R: "recursive",
};
const ALLOWED_SHORT_GREP = new Set("rRnHhIiSFEwlcs".split(""));
const GREP_LONG_BOOL = new Map(
    Object.entries({
        "--ignore-case": "ignoreCase",
        "--smart-case": "smartCase",
        "--fixed-strings": "fixed",
        "--extended-regexp": "extended",
        "--word-regexp": "wordRegexp",
        "--files-with-matches": "filesWithMatches",
        "--count": "countOnly",
        "--recursive": "recursive",
    }),
);
const IGNORED_GREP_LONG = new Set(
    "--line-number --column --vimgrep --with-filename --no-filename --no-heading --heading --no-messages --line-buffered --color --color=never --color=auto --color=always".split(
        " ",
    ),
);
const RG_TYPE_EXTS = new Map(
    Object.entries({
        js: [".js", ".jsx", ".mjs", ".cjs"],
        ts: [".ts", ".tsx", ".mts", ".cts"],
        py: [".py", ".pyi"],
        go: [".go"],
        rs: [".rs"],
        rust: [".rs"],
        java: [".java"],
        rb: [".rb"],
        cs: [".cs"],
        cpp: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".h"],
        c: [".c", ".h"],
        luau: [".luau"],
        lua: [".lua"],
        php: [".php"],
        sh: [".sh", ".bash", ".zsh"],
    }),
);

function tryConsumeFlagVal(tokens, idx, sf, lf) {
    const t = tokens[idx];
    if ((sf && t === sf) || (lf && t === lf))
        return idx + 1 < tokens.length ? { val: tokens[idx + 1], next: idx + 2 } : { err: true };
    if (lf && t.startsWith(`${lf}=`)) return { val: t.slice(lf.length + 1), next: idx + 1 };
    if (sf && t.startsWith(sf) && t.length > sf.length) return { val: t.slice(sf.length), next: idx + 1 };
    return null;
}

/** Adds a file filter that the index can answer. Returns false for any other one. */
function addGlob(state, raw) {
    const g = unquoteArg(raw).trim();
    if (!g || g.startsWith("!")) return false;
    const dm = /^([A-Za-z0-9_./-]+?)\/\*\*?(?:\/\*)?$/.exec(g);
    if (dm) {
        state.globDirs.push(dm[1].replace(/^\.\//, ""));
        return true;
    }
    const em = /^(?:\*\*\/)?\*\.([A-Za-z0-9]+)$/.exec(g);
    if (!em || UNINDEXED_SEARCH_EXTS.has(`.${em[1].toLowerCase()}`)) return false;
    state.globExts.push(`.${em[1].toLowerCase()}`);
    return true;
}

function addExcludedDir(state, raw) {
    const dir = unquoteArg(raw).replace(/\/+$/, "");
    if (!dir || /[*?[\]]|\.\./.test(dir)) return false;
    state.excludedDirs.push(dir);
    return true;
}

function addFileType(state, raw) {
    const exts = RG_TYPE_EXTS.get(unquoteArg(raw).trim().toLowerCase());
    if (!exts) return false;
    state.globExts.push(...exts);
    return true;
}

const addPattern = (state, raw) => Boolean(raw && state.patterns.push(raw));

const setNumber = (field) => (state, raw) => {
    if (!/^\d+$/.test(raw) || (field === "maxCount" && Number(raw) <= 0)) return false;
    state[field] = Number(raw);
    return true;
};

/** Flags with a value: the short and long name, and what takes the value. That returns false for one it can't use. */
const GREP_VALUE_FLAGS = [
    ["-g", "--glob", addGlob],
    [null, "--include", addGlob],
    [null, "--exclude-dir", addExcludedDir],
    ["-t", "--type", addFileType],
    ["-e", "--regexp", addPattern],
    ["-C", "--context", setNumber("ctxLines")],
    ["-A", "--after-context", setNumber("afterLines")],
    ["-B", "--before-context", setNumber("beforeLines")],
    ["-m", "--max-count", setNumber("maxCount")],
];

/**
 * Reads the flag at `idx` into the state. Returns the index after it, or -1 for a flag that plexer has no answer to.
 */
function consumeGrepFlag(state, tokens, idx) {
    for (const [short, long, take] of GREP_VALUE_FLAGS) {
        const hit = tryConsumeFlagVal(tokens, idx, short, long);
        if (hit) return !hit.err && take(state, hit.val) ? hit.next : -1;
    }
    const t = tokens[idx];
    if (GREP_LONG_BOOL.has(t)) state[GREP_LONG_BOOL.get(t)] = true;
    else if (IGNORED_GREP_LONG.has(t)) return idx + 1;
    else if (t.startsWith("--")) return -1;
    else if (t.startsWith("-") && t.length > 1) {
        for (const ch of t.slice(1)) {
            if (!ALLOWED_SHORT_GREP.has(ch)) return -1;
            if (GREP_SHORT_FIELDS[ch]) state[GREP_SHORT_FIELDS[ch]] = true;
        }
    } else state.positionals.push(t);
    return idx + 1;
}

/** The patterns as JavaScript expressions, or null when one of them is empty or can't be used. */
function toSearchPatterns(raw, { fixed, extended, ignoreCase }) {
    const patterns = fixed || extended ? raw : raw.map((pattern) => translatePosixBreToEre(pattern));
    if (!patterns.length || !patterns.every(Boolean)) return null;
    if (fixed) return patterns;
    try {
        for (const pattern of patterns) compileSafeUserRegex(pattern, ignoreCase ? "im" : "m");
    } catch {
        return null;
    }
    return patterns;
}

function parseGrepLikeArgs(tokens) {
    const isGitGrep = tokens[0] === "git" && tokens[1] === "grep";
    if (!isGitGrep && !["grep", "egrep", "fgrep", "rg"].includes(tokens[0])) return null;
    const state = {
        fixed: tokens[0] === "fgrep",
        ignoreCase: false,
        smartCase: false,
        extended: tokens[0] === "egrep" || tokens[0] === "rg",
        recursive: tokens[0] === "rg" || isGitGrep,
        wordRegexp: false,
        filesWithMatches: false,
        countOnly: false,
        ctxLines: null,
        beforeLines: null,
        afterLines: null,
        maxCount: null,
        patterns: [],
        positionals: [],
        globDirs: [],
        globExts: [],
        excludedDirs: [],
    };
    for (let i = isGitGrep ? 2 : 1; i < tokens.length; ) {
        if (tokens[i] === "--") {
            state.positionals.push(...tokens.slice(i + 1));
            break;
        }
        i = consumeGrepFlag(state, tokens, i);
        if (i < 0) return null;
    }
    if (state.filesWithMatches && state.countOnly) return null;
    const rawPats = state.patterns.length ? state.patterns : state.positionals.splice(0, 1);
    if (state.smartCase && rawPats.every((p) => !/[A-Z]/.test(p))) state.ignoreCase = true;
    const patterns = toSearchPatterns(rawPats, state);
    return patterns && { ...state, patterns, paths: state.positionals };
}

function collectDirectIndexedFilesForGlob(graph, relDir, dotExt, maxFiles = 96, suffixFilter = null) {
    const lk = getIndexedPathLookup(graph);
    if (!lk) return null;
    const prefix = relDir && relDir !== "." ? `${relDir}/` : "",
        out = [];
    for (const rel of lk.files) {
        if (prefix && !rel.startsWith(prefix)) continue;
        if (suffixFilter ? !rel.toLowerCase().endsWith(suffixFilter) : extname(rel).toLowerCase() !== dotExt) continue;
        if (!(prefix ? rel.slice(prefix.length) : rel).includes("/")) {
            out.push(rel);
            if (out.length > maxFiles) return null;
        }
    }
    return out.length ? out.sort() : null;
}

function collectGrepTargetScopes(parsedPaths, execRepo, absGraph, graph, extraExts = [], isRecursive = false) {
    if (!parsedPaths.length) {
        const relExec = normalizeRelFile(relative(absGraph, resolve(execRepo)));
        if (relExec !== "." && !isOutsideRelativePath(relExec))
            return isIgnoredRepoSubpath(relExec) || !pathHasIndexedMatches(graph, relExec) ? null : [relExec];
        return pathHasIndexedMatches(graph, ".") ? [] : null;
    }
    const lk = getIndexedPathLookup(graph),
        scopes = [],
        globExtByDir = new Map(),
        nonGlobExts = new Set();
    let sawGlob = false,
        sawNonGlob = false;
    for (const rawPath of parsedPaths) {
        const cleanRaw = expandLeadingHomeTilde(rawPath);
        if (/[*?[\]]/.test(cleanRaw)) {
            sawGlob = true;
            const gm = /^(?:([A-Za-z0-9_./-]+?)\/)?(\*\*\/)?\*((?:\.[A-Za-z0-9_-]+)*)\.([A-Za-z0-9]+)$/.exec(cleanRaw);
            const dotExt = gm ? `.${gm[4].toLowerCase()}` : "";
            const fullSuffix = gm && gm[3] ? `${gm[3].toLowerCase()}${dotExt}` : null;
            if (!gm || UNINDEXED_SEARCH_EXTS.has(dotExt)) return null;
            const absDir = resolve(execRepo, gm[1] || "."),
                relDir = normalizeRelFile(relative(absGraph, absDir)) || ".";
            if (
                relDir !== "."
                    ? isIgnoredRepoSubpath(relDir) || !existsSync(absDir) || !pathHasIndexedMatches(graph, relDir)
                    : !pathHasIndexedMatches(graph, ".")
            )
                return null;
            const pfx = relDir !== "." ? `${relDir}/` : "";
            const hasSubdirExt = Boolean(
                !gm[2] &&
                    !isRecursive &&
                    lk &&
                    [...lk.files].some(
                        (r) =>
                            (!pfx || r.startsWith(pfx)) &&
                            extname(r).toLowerCase() === dotExt &&
                            (pfx ? r.slice(pfx.length) : r).includes("/"),
                    ),
            );
            if (fullSuffix) {
                if (gm[2]) return null;
                const matchedFiles = collectDirectIndexedFilesForGlob(graph, relDir, dotExt, 96, fullSuffix);
                if (!matchedFiles) return null;
                scopes.push(...matchedFiles);
            } else if (hasSubdirExt) {
                const directFiles = collectDirectIndexedFilesForGlob(graph, relDir, dotExt);
                if (!directFiles) return null;
                scopes.push(...directFiles);
            } else if (relDir !== ".") scopes.push(relDir);
            (globExtByDir.get(relDir) ?? globExtByDir.set(relDir, new Set()).get(relDir)).add(dotExt);
            extraExts.push(dotExt);
        } else {
            sawNonGlob = true;
            const absP = resolve(execRepo, cleanRaw),
                rel = normalizeRelFile(relative(absGraph, absP));
            if (rel === "." || rel === "") {
                if (!pathHasIndexedMatches(graph, ".")) return null;
                continue;
            }
            const isFile = Boolean(tryStatSync(absP)?.isFile());
            const ext = isFile ? extname(absP).toLowerCase() : "";
            const unindexed = Boolean(isFile && UNINDEXED_SEARCH_EXTS.has(ext));
            if (isIgnoredRepoSubpath(rel) || !existsSync(absP) || unindexed || !pathHasIndexedMatches(graph, rel))
                return null;
            if (ext) nonGlobExts.add(ext);
            else nonGlobExts.add("*");
            scopes.push(rel);
        }
    }
    const allGlobExts = new Set([...globExtByDir.values()].flatMap((s) => [...s]));
    const mixedSafe =
        sawGlob && sawNonGlob && !nonGlobExts.has("*") && [...nonGlobExts].every((e) => allGlobExts.has(e));
    if (
        (sawGlob && sawNonGlob && !mixedSafe) ||
        (globExtByDir.size > 1 && new Set([...globExtByDir.values()].map((s) => [...s].sort().join(","))).size > 1)
    )
        return null;
    return scopes;
}

function buildGrepArgvForRepo(repoDir, paths, parsed, combined, execRepo, getGraph, agyState, tailPipe) {
    const absGraph = resolve(repoDir);
    if (!existsSync(contextDirFor(repoDir))) return null;
    const graph = typeof getGraph === "function" ? getGraph(repoDir) : loadGraphCached(contextDirFor(repoDir));
    const lk = graph?.nodes?.length ? getIndexedPathLookup(graph) : null;
    if (!lk) return null;
    const hasIndexedExclude = parsed.excludedDirs.some((raw) => {
        const d = normalizeRelFile(raw);
        return (
            !d || (!SAFE_IGNORED_EXCLUDE_DIRS.has(d) && (lk.dirs.has(d) || lk.files.has(d) || lk.dirSegments.has(d)))
        );
    });
    if (hasIndexedExclude) return null;
    const extraExts = [...parsed.globExts];
    const scopes = collectGrepTargetScopes(paths, execRepo, absGraph, graph, extraExts, parsed.recursive);
    const uniqueExts = [...new Set(extraExts)];
    if (
        !scopes ||
        (uniqueExts.length &&
            ![...lk.files].some(
                (r) =>
                    (!scopes.length || scopes.some((s) => r === s || r.startsWith(`${s}/`))) &&
                    uniqueExts.includes(extname(r).toLowerCase()),
            ))
    )
        return null;
    const argv = ["grep"],
        hasDash = combined.patterns.some((p) => p.startsWith("-"));
    if (!hasDash) argv.push(...combined.patterns);
    for (const [on, fl] of [
        [combined.fixedMode, "--fixed"],
        [parsed.ignoreCase, "-i"],
        [parsed.wordRegexp, "-w"],
        [parsed.filesWithMatches, "-l"],
        [parsed.countOnly, "-c"],
    ])
        if (on) argv.push(fl);
    for (const [v, fl] of [
        [parsed.ctxLines, "-C"],
        [parsed.beforeLines, "-B"],
        [parsed.afterLines, "-A"],
        [parsed.maxCount, "-m"],
        [tailPipe?.headLines ?? null, "--max-lines"],
    ])
        if (v !== null) argv.push(fl, String(v));
    for (const s of new Set(scopes)) argv.push("--in", s);
    for (const ex of uniqueExts) argv.push("--ext", ex);
    if (hasDash) argv.push("--", ...combined.patterns);
    const exactKey = `cmd:${normalizeRelFile(absGraph)}:${argv.join("\0")}`;
    if (agyState?.seenSearchKeys?.length) {
        const digest = promptDigest(exactKey);
        if (
            agyState.seenSearchKeys.some(
                (k) => typeof k === "string" && (k === digest || k.replace(/\\/g, "/") === exactKey),
            )
        )
            return null;
    }
    return argv;
}

const appendSessionToArgv = (argv, cleanSid) => {
    if (!cleanSid) return argv;
    const dd = argv.indexOf("--");
    return dd >= 0
        ? [...argv.slice(0, dd), "--session", cleanSid, ...argv.slice(dd)]
        : [...argv, "--session", cleanSid];
};

function resolveSearchSpec(
    tokens,
    execRepo,
    graphRepo,
    getGraph,
    agyState,
    tailPipe,
    { allowMultiRepo = false, cleanSid = "" } = {},
) {
    if (
        tailPipe &&
        (tailPipe.sorted ||
            tailPipe.tailLines !== null ||
            tailPipe.tailPlusStart !== null ||
            tailPipe.sedRanges ||
            tailPipe.countLines)
    )
        return null;
    const parsed = parseGrepLikeArgs(tokens);
    if (!parsed) return null;
    const rawPaths = parsed.globDirs.length
        ? parsed.paths.length
            ? parsed.paths.filter((p) => p !== "." && p !== "./").concat(parsed.globDirs)
            : parsed.globDirs
        : parsed.paths;
    const effPaths = expandSafeBracePaths(rawPaths);
    if (effPaths === null) return null;
    let combined = { patterns: parsed.patterns, fixedMode: parsed.fixed };
    if (parsed.patterns.length >= 2) {
        const joined = parsed.patterns.map((p) => `(?:${parsed.fixed ? escapeRegExp(p) : p})`).join("|");
        try {
            compileSafeUserRegex(joined, parsed.ignoreCase ? "im" : "m");
        } catch (err) {
            if (err instanceof Error) return null;
            throw err;
        }
        combined = { patterns: [joined], fixedMode: false };
    }
    const effRepo = resolveSharedTargetGraphRepo(effPaths, execRepo, graphRepo);
    const singleArgv = effRepo
        ? buildGrepArgvForRepo(effRepo, effPaths, parsed, combined, execRepo, getGraph, agyState, tailPipe)
        : null;
    if (singleArgv) return { kind: "single", argv: singleArgv, graphRepo: effRepo };
    if (!allowMultiRepo || parsed.globDirs.length || effPaths.length < 2) return null;
    const byRepo = new Map();
    for (const raw of effPaths) {
        const hit = resolvePathIndexedRepo(raw, execRepo);
        if (!hit) return null;
        (byRepo.get(hit.repo) ?? byRepo.set(hit.repo, []).get(hit.repo)).push(hit.clean);
    }
    if (byRepo.size < 2 || byRepo.size > 4) return null;
    const parts = [];
    for (const [repo, repoPaths] of byRepo) {
        const argv = buildGrepArgvForRepo(repo, repoPaths, parsed, combined, execRepo, getGraph, agyState, tailPipe);
        if (!argv) return null;
        parts.push(formatPlexerEnvCmd(repo, appendSessionToArgv(argv, cleanSid)));
    }
    return { kind: "multi", cmd: parts.join(" && ") };
}

function tryRewriteGitLogCommand(tokens, execRepo = null, repoRoot = null) {
    if (tokens[0] !== "git" || tokens[1] !== "log") return null;
    if (
        tokens.some(
            (t, i) =>
                /^-\d+$/.test(t) ||
                t === "-n" ||
                /^-n\d+$/.test(t) ||
                t.startsWith("--max-count") ||
                t.startsWith("-L") ||
                (i > 1 && tokens[i - 1] === "-n" && /^\d+$/.test(t)),
        )
    )
        return null;
    const envPrefix =
        execRepo && repoRoot && resolve(execRepo) !== resolve(repoRoot) ? `env -C ${quoteShellToken(execRepo)} ` : "";
    const insertExtra = (extra) => {
        const out = [...tokens.slice(0, 2), ...extra, ...tokens.slice(2)];
        return `${envPrefix}${out.map(quoteShellToken).join(" ")}`;
    };
    if (tokens.includes("-p") || tokens.includes("--patch")) return insertExtra(["-n", "3"]);
    if (tokens.some((t) => /^(?:-[SG]|--(?:grep|since|after)(?:=|$)|--all$|--graph$)/.test(t))) return null;
    return insertExtra(
        tokens.some((t) =>
            /^(?:--(?:oneline|stat|shortstat|numstat|name-only|name-status)$|--(?:format|pretty))/.test(t),
        )
            ? ["-n", "15"]
            : ["--oneline", "-n", "15"],
    );
}

export function rewriteChainedExplorationToBatch(
    cmd,
    { repoRoot, execCwd = null, sessionId = null, getGraph = null, agyState = null } = {},
) {
    if (typeof cmd !== "string" || (!cmd.includes("&&") && !cmd.includes(";")) || cmd.includes("\n")) return null;
    const segments = splitShellSegments(cmd, "explore");
    if (!segments || segments.length < 2) return null;
    const startDir = execCwd || repoRoot;
    let curExec = startDir ? resolve(startDir) : null,
        sharedRepo = null,
        sawRewritten = false;
    const cleanSid = normalizeSessionId(sessionId),
        batchItems = [];
    let sliceBytes = 0;
    for (const seg of segments) {
        const ut = unwrapHarmlessShellTail(seg),
            rawToks = ut ? tokenizeShellSegment(ut.cmd) : null;
        if (!rawToks?.length) return null;
        if (rawToks[0] === "cd" && rawToks.length === 2 && !ut.tailPipe) {
            curExec = resolveSafeCdTarget(curExec, rawToks[1]);
            if (!curExec) return null;
            continue;
        }
        if ((rawToks[0] === "echo" || rawToks[0] === "printf") && !ut.tailPipe) continue;
        const u = unwrapEnvCommandTokens(rawToks);
        if (!u || u.hasEnvVars || !u.rest?.length) return null;
        const segExec = u.envCwd ? (curExec ? resolve(curExec, expandLeadingHomeTilde(u.envCwd)) : null) : curExec;
        if (!segExec) return null;
        const segGraph = nearestPlexerRoot(segExec)?.root ?? segExec;
        const pParsed = !ut.tailPipe ? parsePlexerCommandTokens(rawToks) : null;
        let itemArgv, itemRepo;
        if (pParsed) {
            // `_batch` rejects a nested batch.
            if (pParsed.argv[0] === "batch") return null;
            if (!existsSync(contextDirFor(segGraph)) || resolve(segExec) !== resolve(segGraph)) return null;
            const hasSess = pParsed.argv.some((a) => a === "--session" || a.startsWith("--session="));
            itemArgv = cleanSid && !hasSess ? appendSessionToArgv(pParsed.argv, cleanSid) : pParsed.argv;
            itemRepo = segGraph;
        } else {
            const built =
                tryBuildFileSliceArgv(u.rest, segExec, segGraph, ut.tailPipe) ??
                resolveSearchSpec(u.rest, segExec, segGraph, getGraph, agyState, ut.tailPipe);
            if (!built?.argv) return null;
            itemArgv = appendSessionToArgv(built.argv, cleanSid);
            itemRepo = built.graphRepo;
            sliceBytes += built.outputBytes ?? 0;
            sawRewritten = true;
        }
        const normRepo = resolve(itemRepo);
        if (sharedRepo !== null && sharedRepo !== normRepo) return null;
        sharedRepo = normRepo;
        batchItems.push(itemArgv);
    }
    if (!sawRewritten || !sharedRepo || !batchItems.length) return null;
    // The batch pool would cut lines the caller asked for by number.
    if (batchItems.length > 1 && sliceBytes > BATCH_MAX_BYTES * 0.95) return null;
    return batchItems.length === 1
        ? formatPlexerEnvCmd(sharedRepo, batchItems[0])
        : formatPlexerEnvCmd(sharedRepo, [
              "_batch",
              Buffer.from(JSON.stringify(batchItems), "utf8").toString("base64url"),
          ]);
}

export function rewriteShellExplorationCommand(
    cmd,
    { repoRoot, execCwd = null, sessionId = null, getGraph = null, agyState = null } = {},
) {
    if (typeof cmd !== "string" || !cmd.trim() || cmd.includes("\n")) return null;
    const startDir = execCwd || repoRoot;
    const r = resolveLeadingCdAndExecTokens(cmd, startDir, { allowHarmlessTail: true });
    if (!r?.execRepo || !r.graphRepo) return null;
    const cleanSid = normalizeSessionId(sessionId);
    const slice = tryBuildFileSliceArgv(r.tokens, r.execRepo, r.graphRepo, r.tailPipe);
    if (slice) return formatPlexerEnvCmd(slice.graphRepo, appendSessionToArgv(slice.argv, cleanSid));
    const search = resolveSearchSpec(r.tokens, r.execRepo, r.graphRepo, getGraph, agyState, r.tailPipe, {
        allowMultiRepo: true,
        cleanSid,
    });
    if (search)
        return search.kind === "multi"
            ? search.cmd
            : formatPlexerEnvCmd(search.graphRepo, appendSessionToArgv(search.argv, cleanSid));
    return !r.tailPipe && existsSync(contextDirFor(r.graphRepo))
        ? tryRewriteGitLogCommand(r.tokens, r.execRepo, startDir)
        : null;
}

function classifyCommandSearch(cmd, repoRoot) {
    const empty = { searchKey: null, diffKey: null };
    const r =
        typeof cmd === "string" && cmd.trim()
            ? resolveLeadingCdAndExecTokens(cmd, repoRoot, { allowHarmlessTail: true })
            : null;
    if (!r) return empty;
    const repoKey = normalizeRelFile(resolve(r.graphRepo || repoRoot || ""));
    const { sorted, countLines, headLines, tailLines, tailPlusStart } = r.tailPipe ?? {};
    const tailTag = r.tailPipe
        ? `\0|${sorted ? "s" : ""}${countLines ? "wc" : ""}:${headLines ?? ""}:${tailLines ?? ""}:${tailPlusStart ?? ""}`
        : "";
    const pParsed = parsePlexerCommandTokens(r.tokens, { allowAnySub: true });
    if (pParsed) {
        const cleanArgv = [];
        for (let i = 0; i < pParsed.argv.length; i++) {
            const a = String(pParsed.argv[i]);
            if (a === "--session" || a === "--dir") {
                i++;
                continue;
            }
            if (!a.startsWith("--session=") && !a.startsWith("--dir=") && a !== "--no-refresh") cleanArgv.push(a);
        }
        return {
            searchKey: DEDUP_SEARCH_SUBCOMMANDS.has(cleanArgv[0])
                ? `cmd:${repoKey}:${cleanArgv.join("\0")}${tailTag}`
                : null,
            diffKey: null,
        };
    }
    const [prog, sub] = r.tokens;
    if (prog === "git" && sub === "diff")
        return {
            searchKey: null,
            diffKey: `git-diff:${repoKey}:${r.tokens
                .slice(2)
                .filter((t) => t !== "--no-pager")
                .join("\0")}${tailTag}`,
        };
    if (prog === "git" && (sub === "grep" || sub === "log"))
        return {
            searchKey: sub === "grep" ? `git-grep:${repoKey}:${r.tokens.slice(2).join("\0")}${tailTag}` : null,
            diffKey: null,
        };
    if (/^(?:e?grep|fgrep|rg|find)$/.test(prog))
        return {
            searchKey: prog === "find" ? null : `raw-grep:${repoKey}:${r.tokens.join("\0")}${tailTag}`,
            diffKey: null,
        };
    return empty;
}

export function recordBlockedKey(agyState, listKey, lastKey, value) {
    if (!agyState || !value) return;
    const list = Array.isArray(agyState[listKey]) ? agyState[listKey].filter((k) => k !== value) : [];
    list.push(value);
    agyState[listKey] = list.slice(-16);
    agyState[lastKey] = value;
}

function consumeBlockedSearchKey(agyState, key) {
    if (!agyState) return;
    if (Array.isArray(agyState.blockedSearchKeys))
        agyState.blockedSearchKeys = agyState.blockedSearchKeys.filter((k) => k !== key);
    if (agyState.lastBlockedSearchKey === key) agyState.lastBlockedSearchKey = null;
}

function denyOnceThenAllow(agyState, key, reason) {
    key = promptDigest(key);
    if (agyState?.lastBlockedSearchKey === key || agyState?.blockedSearchKeys?.includes(key)) {
        consumeBlockedSearchKey(agyState, key);
        return null;
    }
    recordBlockedKey(agyState, "blockedSearchKeys", "lastBlockedSearchKey", key);
    return { decision: "deny", reason };
}

/**
 * Finds an indexed file named by a command that ran in one of `dirs`. The candidate written last is the one it edited.
 */
function resolveIndexedTargetArg(rawArg, dirs, realRoot, indexedSet) {
    const clean = rawArg ? expandLeadingHomeTilde(rawArg).trim() : "";
    if (!clean || clean.startsWith("-") || /[*?[\]]|^(?:\/tmp\/|\\tmp\\)/.test(clean)) return null;
    const [edited] = dirs
        .map((dir) => ({ path: resolve(dir, clean), stat: tryStatSync(resolve(dir, clean)) }))
        .filter(({ stat }) => stat?.isFile())
        .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    if (!edited) return null;
    const rel = normalizeRelFile(relative(realRoot, join(tryRealpath(dirname(edited.path)), basename(edited.path))));
    return !isIgnoredRepoSubpath(rel) && indexedSet.has(rel) ? rel : null;
}

function detectShellSourceEditInSegment(tokens, resTarget, includeRedirects = false) {
    const prog = tokens?.[0];
    if (!prog) return [];
    if (prog === "sed" || prog === "perl") {
        const isPerl = prog === "perl",
            posArgs = [];
        let inPlace = false,
            sawScript = false;
        for (let i = 1; i < tokens.length; i++) {
            const t = tokens[i];
            if (t === "--") {
                posArgs.push(...tokens.slice(i + 1));
                break;
            }
            if (
                t === "--in-place" ||
                t.startsWith("--in-place=") ||
                (isPerl ? /^-[^-]*i/.test(t) : t === "-i" || /^-(?:[A-Za-z]*i[A-Za-z]*|i.*)$/.test(t))
            ) {
                inPlace = true;
                if (isPerl && t.includes("e")) sawScript = true;
            } else if ((isPerl ? t === "-e" || t === "-E" : t === "-e" || t === "-f") && i + 1 < tokens.length) {
                sawScript = true;
                i++;
            } else if (!t.startsWith("-")) {
                if (!sawScript) sawScript = true;
                else posArgs.push(t);
            }
        }
        return inPlace ? posArgs.map(resTarget).filter(Boolean) : [];
    }
    if (includeRedirects && prog === "tee") {
        let afterDash = false;
        return tokens
            .slice(1)
            .filter((t) => (t === "--" ? ((afterDash = true), false) : afterDash || !t.startsWith("-")))
            .map(resTarget)
            .filter(Boolean);
    }
    const isPy = prog === "python" || prog === "python3" || /\/python3?$/.test(prog);
    const isNode = !isPy && (prog === "node" || /\/node$/.test(prog));
    if (!isPy && !isNode) return [];
    let code = null;
    const extraArgs = [];
    for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (code !== null) {
            extraArgs.push(t);
            continue;
        }
        if ((isNode && (t === "--test" || t === "--check" || t === "-c")) || (!isNode && t === "-m")) return [];
        if ((isNode ? t === "-e" || t === "--eval" : t === "-c") && i + 1 < tokens.length) code = tokens[++i];
        else if (isNode && t.startsWith("--eval=")) code = t.slice(7);
        else if (!isNode && t.startsWith("-c") && t.length > 2) code = t.slice(2);
        else if (!t.startsWith("-")) return [];
    }
    if (!code || !(isNode ? NODE_INLINE_WRITE_RE : PY_INLINE_WRITE_RE).test(code)) return [];
    return detectInlineWriteIndexedFiles({ code, extraArgs }, isNode, {
        resolveTarget: resTarget,
        extractFallback: (c, extra) => [
            ...new Set(
                [...extra, ...[...c.matchAll(/(['"])((?:\\.|(?!\1|\\).){1,240})\1/g)].map((m) => m[2])]
                    .map(resTarget)
                    .filter(Boolean),
            ),
        ],
    });
}

function extractUnquotedRedirectTargets(seg) {
    const targets = [];
    scanShellOutsideQuotes(
        seg,
        (_state, s, i, ch) => {
            if (ch !== ">") return null;
            const prev = i > 0 ? s[i - 1] : "";
            if (prev === ">" || prev === "&") return null;
            if (/[0-9]/.test(prev) && (i === 1 || /[\s|;&]/.test(s[i - 2]))) return null;
            const m = /^>{1,2}\s*(?!&)(?:'([^']+)'|"([^"]+)"|([^\s;&|'"<>]+))/.exec(s.slice(i));
            if (!m) return null;
            const raw = m[1] ?? m[2] ?? m[3] ?? "";
            if (raw && raw !== "/dev/null") targets.push(raw);
            return i + m[0].length - 1;
        },
        { checkDquoteExpand: false },
    );
    return targets;
}

/**
 * Leaves out text that `cat` or `tee` only writes to a file and nothing runs, and joins lines that a backslash
 * continues.
 */
const withoutWrittenText = (cmd) =>
    cmd
        .replace(
            /^((?:.*[;&|(]\s*)?(?:cat|tee)\b[^\n]*?<<-?[ \t]*(["']?)(\w+)\2[^\n]*)\n(?:[^]*?\n)??[ \t]*\3[ \t]*(?=\n|$)/gm,
            (all, first, _quote, _end, at) => {
                const file = /(?:>|\btee\s)\s*["']?([^\s"'<>|]+)/.exec(first)?.[1];
                const runs =
                    file &&
                    new RegExp(
                        `(?:^|[;&|\\n(])\\s*(?:(?:ba|z|da)?sh\\s+(?:-\\w+\\s+)*|source\\s+|\\.\\s+)?["']?(?:\\./)?${escapeRegExp(file)}`,
                    );
                return runs && runs.test(cmd.slice(at + all.length)) ? all : first;
            },
        )
        .replace(/\\\r?\n/g, " ");

/** The text that `bash -c "..."` runs. After a script name, `-c` belongs to the script. */
function shellScriptArg(tokens) {
    if (!/^(?:\S*\/)?(?:ba|z|da)?sh$/.test(tokens[0])) return null;
    const at = tokens.findIndex((token, i) => i && !/^-[a-z]+$/.test(token));
    return at > 1 && tokens.slice(1, at).some((token) => token.includes("c")) ? tokens[at] : null;
}

/**
 * The indexed files that `rm`, `mv`, `git rm` or `git mv` named, by themselves or by a folder or pattern, and that do
 * not exist any more.
 */
function goneFilesOf(tokens, dirs, realRoot, indexedSet) {
    const args = tokens[0] === "git" ? tokens.slice(1) : tokens;
    if (args[0] !== "rm" && args[0] !== "mv") return [];
    const starts = args
        .slice(1)
        .filter((arg) => arg && !arg.startsWith("-"))
        .flatMap((arg) => {
            const [start, ...pattern] = expandLeadingHomeTilde(arg).split(/[*?[{]/),
                isWhole = !pattern.length;
            const full = isWhole ? start.replace(/\/+$/, "") : start;
            return dirs
                .map((dir) =>
                    normalizeRelFile(
                        relative(realRoot, resolve(tryRealpath(dir) ?? dir, full)) + (full.endsWith("/") ? "/" : ""),
                    ),
                )
                .map((path) => ({ path, isWhole }));
        })
        .filter(({ path }) => path && !path.startsWith(".."));
    const isNamed = (file) =>
        starts.some(({ path, isWhole }) =>
            isWhole ? file === path || file.startsWith(`${path}/`) : file.startsWith(path),
        );
    return [...indexedSet].filter(
        (file) => isNamed(file) && !isIgnoredRepoSubpath(file) && !existsSync(join(realRoot, file)),
    );
}

export function detectShellSourceEdit(cmd, repoRoot, getGraph = null, opts = {}) {
    const includeRedirects = Boolean(opts?.includeRedirects);
    if (
        typeof cmd !== "string" ||
        !repoRoot ||
        !(includeRedirects ? /\b(?:sed|perl|python3?|node|tee|rm|mv)\b|>{1,2}/ : /\b(?:sed|perl|python3?|node)\b/).test(
            cmd,
        )
    )
        return null;
    const command = withoutWrittenText(cmd),
        segments = splitShellSegments(command, "strict") ?? splitShellSegments(command, "loose") ?? [];
    if (!segments.length) return null;
    const root = resolve(repoRoot),
        contextDir = contextDirFor(root);
    const graph = !existsSync(contextDir)
        ? null
        : typeof getGraph === "function"
          ? getGraph(root)
          : loadGraphCached(contextDir);
    const indexedSet = getIndexedPathLookup(graph)?.fileLike;
    if (!indexedSet?.size) return null;
    const hits = new Set(),
        gone = new Set(),
        realRoot = tryRealpath(root),
        reported = resolve(opts.execCwd ?? root);
    const enter = (dirs, rawDir) => {
        // An unknown directory leaves no place, so nothing is claimed about it.
        if (rawDir === "$(git rev-parse --show-toplevel)") return [root];
        const dir = expandLeadingHomeTilde(rawDir);
        if (isAbsolute(dir)) return [dir];
        if (!dirs.length || !dir || /^[-~+]|[$`]/.test(dir)) return [];
        return [...dirs.map((from) => resolve(from, dir)), reported];
    };
    const walk = (parts, dirs) => {
        const pushed = [],
            outer = [];
        for (const seg of parts) {
            if (seg === "(") {
                outer.push([dirs, pushed.length]);
                continue;
            }
            if (seg === ")") {
                if (outer.length) [dirs, pushed.length] = outer.pop();
                continue;
            }
            const rawToks =
                    tokenizeShellSegment(
                        seg.replace(/^(?:(?:[{!]|then|do|else|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"'$`]*))\s+)+/, ""),
                    ) ?? [],
                [prog] = rawToks;
            if (prog === "cd" || prog === "pushd") {
                if (prog === "pushd") pushed.push(dirs);
                dirs = enter(
                    dirs,
                    rawToks
                        .slice(1)
                        .join(" ")
                        .replace(/\s*(?:\d|&)?>{1,2}\s*\S+/g, ""),
                );
                continue;
            }
            if (prog === "popd") {
                dirs = pushed.pop() ?? [];
                continue;
            }
            const u = rawToks.length ? unwrapEnvCommandTokens(rawToks) : null,
                rest = u?.rest ?? [];
            const segDirs = u?.envCwd ? enter(dirs, u.envCwd) : dirs;
            const script = rest.length ? shellScriptArg(rest) : null;
            if (script) walk(splitShellSegments(script, "loose") ?? [], segDirs);
            const resTarget = (raw) => resolveIndexedTargetArg(raw, segDirs, realRoot, indexedSet);
            const redirects = includeRedirects
                ? extractUnquotedRedirectTargets(seg).map(resTarget).filter(Boolean)
                : [];
            for (const rel of [...redirects, ...detectShellSourceEditInSegment(u?.rest, resTarget, includeRedirects)])
                hits.add(rel);
            if (includeRedirects) for (const rel of goneFilesOf(rest, segDirs, realRoot, indexedSet)) gone.add(rel);
        }
    };
    // The host may report the directory from before or after the command, so every place it may be in is kept.
    walk(segments, [reported, root]);
    return hits.size || gone.size
        ? { repoKey: normalizeRelFile(root), files: [...hits].sort(), gone: [...gone].sort() }
        : null;
}

export function detectShellSourceRead(cmd, repoRoot, execCwd = null) {
    if (typeof cmd !== "string" || !cmd.trim() || !repoRoot) return null;
    if (/\bplexer(?:\.js)?\b/.test(cmd)) return null;
    const segments = splitSafeChainedCommands(cmd);
    if (!segments || segments.length !== 1) return null;
    const unwrapped = unwrapHarmlessShellTail(segments[0]);
    if (!unwrapped?.cmd) return null;
    const rawToks = tokenizeShellSegment(unwrapped.cmd);
    if (!rawToks?.length) return null;
    const execRepo = execCwd ? resolve(execCwd) : resolve(repoRoot);
    const built = tryBuildFileSliceArgv(rawToks, execRepo, resolve(repoRoot), unwrapped.tailPipe);
    if (!built?.argv?.length || built.argv[0] !== "read") return null;
    const spans = [];
    for (const spec of built.argv.slice(1)) {
        const m = /^(.+):L(\d+)-L(\d+)$/.exec(String(spec));
        if (!m) continue;
        spans.push({ rel: normalizeRelFile(m[1]), start: Number(m[2]), end: Number(m[3]) });
    }
    return spans.length ? { repoRoot: built.graphRepo || resolve(repoRoot), spans } : null;
}

export function evaluateSearchAndGatePreTool({
    toolName,
    toolArgs,
    effectiveCmd = null,
    repoRoot = "",
    agyState = null,
    getGraph = null,
}) {
    const isShell = SHELL_TOOL_RE.test(toolName);
    const rawCmd = isShell
        ? (effectiveCmd ?? unquoteCommandLine(toolArgs?.CommandLine ?? toolArgs?.command ?? toolArgs?.cmd))
        : null;
    if (isShell && rawCmd && agyState) {
        const shellEdit = detectShellSourceEdit(rawCmd, repoRoot, getGraph);
        if (shellEdit) {
            const targetList = shellEdit.files.join(", ");
            const refactorHint =
                shellEdit.files.length >= 3 ? " (or `plexer rename`/`move`/`refactor` for multi-file refactors)" : "";
            const deny = denyOnceThenAllow(
                agyState,
                `shell-edit:${shellEdit.repoKey}:${targetList}`,
                `[plexer] Edit ${targetList} with your native edit tool${refactorHint} instead of shell scripts (or retry once if intentional batch/codegen edit).`,
            );
            if (deny) return deny;
        }
    }
    const searchInfo = isShell
        ? classifyCommandSearch(rawCmd, repoRoot)
        : SEARCH_TOOL_RE.test(toolName)
          ? {
                diffKey: null,
                searchKey: [
                    "native",
                    toolName.toLowerCase(),
                    normalizeRelFile(resolve(repoRoot || "")),
                    unquoteArg(toolArgs?.SearchDirectory ?? toolArgs?.SearchPath ?? toolArgs?.path ?? ""),
                    toolArgs?.Query ?? toolArgs?.Pattern ?? toolArgs?.pattern ?? "",
                    toolArgs?.MatchPerLine !== false && Boolean(toolArgs?.IsRegex === false || toolArgs?.fixed),
                ].join(":"),
            }
          : { searchKey: null, diffKey: null };
    if (searchInfo.diffKey && agyState) {
        searchInfo.diffKey = promptDigest(searchInfo.diffKey);
        const curEditSeq = Number(agyState.editSeq) || 0;
        if (agyState.lastGitDiffKey === searchInfo.diffKey && Number(agyState.lastGitDiffEditSeq) === curEditSeq) {
            return denyOnceThenAllow(
                agyState,
                searchInfo.diffKey,
                "[plexer] No files have been modified since your previous git diff — reuse the diff already in context (or retry once to force re-running).",
            );
        }
        agyState.lastGitDiffKey = searchInfo.diffKey;
        agyState.lastGitDiffEditSeq = curEditSeq;
        consumeBlockedSearchKey(agyState, searchInfo.diffKey);
    }
    if (searchInfo.searchKey && agyState) {
        searchInfo.searchKey = promptDigest(searchInfo.searchKey);
        const seen = Array.isArray(agyState.seenSearchKeys) ? agyState.seenSearchKeys : [];
        if (seen.includes(searchInfo.searchKey)) {
            return denyOnceThenAllow(
                agyState,
                searchInfo.searchKey,
                "[plexer] Identical search already ran earlier in this session with no intervening file edits — reuse those results directly (or retry once to force re-running).",
            );
        }
        seen.push(searchInfo.searchKey);
        agyState.seenSearchKeys = seen.slice(-64);
        consumeBlockedSearchKey(agyState, searchInfo.searchKey);
    }
    return null;
}
