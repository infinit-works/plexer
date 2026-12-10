/**
 * Safe shell parsing, read/search/log rewriting, duplicate search/diff
 * deduplication, and Turn-6 pre-edit exploration gating shared across hosts.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGraphCached } from '../../context/graph-store.js';
import { nearestPlexerRoot } from '../../graph/root.js';
import { compileSafeUserRegex, translatePosixBreToEre } from '../../search/user-regexp.js';
import { isFileLikeNode, tryStatSync } from '../../util/fs.js';
import { contextDirFor, isLexicallyWithin } from '../../util/paths.js';
import { escapeRegExp, invalidateSpanIfModified, isOutsideRelativePath, normalizeRelFile, unquoteArg } from '../../util/spans.js';
import { detectInlineWriteIndexedFiles } from './inline-write.js';

export const PKG_BIN_PLEXER = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'bin', 'plexer.js');
const DEFAULT_SHELL_CAT_MAX_LINES = 220;
export const BINARY_OR_MEDIA_EXTS = new Set('.png .jpg .jpeg .gif .webp .ico .bmp .tiff .pdf .mp3 .wav .ogg .mp4 .mov .webm .avi .wasm .zip .tar .gz .bz2 .xz .7z .bin .exe .so .dylib .dll .o .a .pyc .class .woff .woff2 .ttf .otf .eot .sqlite .db'.split(' '));
const PLEXER_BATCHABLE_SUBCOMMANDS = new Set('read view ask callers callees impact skeleton grep map blast batch pack diag diff'.split(' '));
const BROAD_SEARCH_SUBCOMMANDS = new Set(['grep', 'ask', 'map', 'skeleton']);
const DEDUP_SEARCH_SUBCOMMANDS = new Set(['grep', 'callers', 'callees', 'ask', 'map', 'skeleton']);
const IGNORED_SUBPATH_PARTS = new Set(['node_modules', '.git', '.agents', '.system_generated', '.gemini', 'plexer']);
const SAFE_IGNORED_EXCLUDE_DIRS = new Set('.git node_modules __pycache__ plexer .plexer .venv venv dist build target .next .cache coverage .tox .mypy_cache .pytest_cache .sert Packages DevPackages'.split(' '));
const UNINDEXED_SEARCH_EXTS = new Set('.json .jsonc .sh .bash .zsh .md .mdx .yaml .yml .toml .ini .cfg .conf .txt .csv .tsv .lock .xml .svg .html .htm .css .scss .less .sql .env .pbtxt .proto .dockerfile'.split(' '));
const EDIT_TOOL_RE = /^(?:edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|sed_file|Edit|MultiEdit|Write|apply_patch|replace)$/i;
const NATIVE_BROAD_SEARCH_TOOL_RE = /^(?:grep_search|Grep|find_by_name|Glob)$/i;
const PY_INLINE_WRITE_RE = /(?:open\s*\([^)]*,\s*['"][wa+]|Path\s*\([^)]*\)\s*\.\s*write_(?:text|bytes)|\.write_(?:text|bytes)\s*\(|shutil\.(?:copy|move)|os\.replace\s*\()/;
const NODE_INLINE_WRITE_RE = /(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|renameSync)\s*\(/;
const SAFE_BRACE_PATH_TOKEN_RE = /^(?:~\/)?[A-Za-z0-9_./-]*\{[A-Za-z0-9_.-]+(?:,[A-Za-z0-9_.-]+){1,23}\}[A-Za-z0-9_./-]*$/;
const TRAILING_HARMLESS_OR_RE = /\s*\|\|\s*(?:true|:)\s*$/;
const AWK_LINE_RANGE_RE = /^(?:NR\s*>=\s*(\d+)\s*&&\s*NR\s*<=\s*(\d+)|NR\s*==\s*(\d+)\s*,\s*NR\s*==\s*(\d+))(?:\s*\{\s*print(?:\s+(?:NR(?:\s*,\s*|\s*["'][^"']{0,8}["']\s*))?\$0)?\s*;?\s*\})?$/;

let cachedPathEnv = null;
let cachedPlexerPathCheck = false;

const expandLeadingHomeTilde = (raw) => { const c = unquoteArg(raw ?? ''); return c.startsWith('~/') ? join(homedir(), c.slice(2)) : c; };
const isSafeLeadingTildeAt = (s, i) => s[i] === '~' && s[i + 1] === '/' && (i === 0 || /[\s=]/.test(s[i - 1]));

function isInsideSafeBraceTokenAt(s, i) {
    let start = i, end = i;
    while (start > 0 && !/[\s;|&<>'"]/.test(s[start - 1])) start--;
    while (end < s.length && !/[\s;|&<>'"]/.test(s[end])) end++;
    const tok = s.slice(start, end);
    return !tok.includes('..') && SAFE_BRACE_PATH_TOKEN_RE.test(tok);
}

function expandSafeBracePaths(rawPaths, maxTotal = 48) {
    if (!Array.isArray(rawPaths) || !rawPaths.length) return rawPaths ?? [];
    const out = [];
    for (const raw of rawPaths) {
        const clean = unquoteArg(raw ?? '');
        if (!clean.includes('{') && !clean.includes('}')) { out.push(raw); }
        else {
            if (clean.includes('..') || !SAFE_BRACE_PATH_TOKEN_RE.test(clean)) return null;
            const open = clean.indexOf('{'), close = clean.indexOf('}');
            for (const item of clean.slice(open + 1, close).split(',')) out.push(`${clean.slice(0, open)}${item}${clean.slice(close + 1)}`);
        }
        if (out.length > maxTotal) return null;
    }
    return out;
}

export const isIgnoredRepoSubpath = (relNorm) => isOutsideRelativePath(relNorm) || relNorm.split('/').some((p) => IGNORED_SUBPATH_PARTS.has(p));

export function readTextLinesSafe(absPath, maxStatBytes = 1024 * 1024) {
    let st, buf;
    try { st = statSync(absPath); } catch { return null; }
    if (!st.isFile() || !st.size || st.size > maxStatBytes || BINARY_OR_MEDIA_EXTS.has(extname(absPath).toLowerCase())) return null;
    try { buf = readFileSync(absPath); } catch { return null; }
    for (let i = 0, n = Math.min(buf.length, 4096); i < n; i++) if (buf[i] === 0) return null;
    const lines = buf.toString('utf8').split(/\r\n|\n/);
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    return { bytes: st.size, mtimeMs: st.mtimeMs, lines };
}

function scanShellOutsideQuotes(raw, onUnquoted, { checkDquoteExpand = true } = {}) {
    const state = { cur: '', quote: null, abort: false };
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (state.quote) {
            if (state.quote === '"' && ch === '\\' && i + 1 < raw.length) { state.cur += ch + raw[++i]; continue; }
            if (checkDquoteExpand && state.quote === '"' && (ch === '`' || (ch === '$' && raw[i + 1] !== undefined && /[A-Za-z_0-9@*#?$!({-]/.test(raw[i + 1])))) return null;
            if (ch === state.quote) state.quote = null;
            state.cur += ch;
            continue;
        }
        if (ch === '\'' || ch === '"') {
            state.quote = ch;
            state.cur += ch;
            continue;
        }
        if (ch === '\\' && i + 1 < raw.length) {
            state.cur += ch + raw[++i];
            continue;
        }
        const nextIdx = onUnquoted(state, raw, i, ch);
        if (state.abort || nextIdx === -1) return null;
        if (typeof nextIdx === 'number') i = nextIdx;
        else state.cur += ch;
    }
    return state.quote ? null : state.cur;
}

function splitShellSegments(cmd, mode = 'strict') {
    if (typeof cmd !== 'string' || !cmd.trim()) return null;
    if (mode === 'explore' && cmd.includes('\n')) return null;
    const s = mode === 'explore' ? cmd.trim().replace(TRAILING_HARMLESS_OR_RE, '').trim() : cmd.trim();
    if (!s) return null;
    const segments = [];
    const tail = scanShellOutsideQuotes(s, (state, raw, i, ch) => {
        const next = raw[i + 1];
        if (mode === 'strict' && /[|><`\n\r$(){}\~#]/.test(ch)) return -1;
        if (mode === 'explore') {
            if ((ch === '|' && next === '|') || /[<`$()#]/.test(ch)) return -1;
            if ((ch === '{' || ch === '}') && !isInsideSafeBraceTokenAt(raw, i)) return -1;
            if (ch === '~' && !isSafeLeadingTildeAt(raw, i)) return -1;
        }
        if ((ch === '&' && next === '&') || ch === ';' || (mode === 'loose' && (ch === '|' || ch === '\n'))) {
            if (state.cur.trim()) segments.push(state.cur.trim());
            state.cur = '';
            return (ch === '&' || (mode === 'loose' && ch === '|' && next === '|')) ? i + 1 : i;
        }
        if (ch === '&') {
            if (mode === 'loose') return null;
            const is2To1 = mode === 'explore' && i >= 2 && raw[i - 2] === '2' && raw[i - 1] === '>' && (i === 2 || /[\s|;&]/.test(raw[i - 3])) && next === '1' && (i + 2 >= raw.length || /[\s|;&]/.test(raw[i + 2]));
            return is2To1 ? null : -1;
        }
        return null;
    }, { checkDquoteExpand: mode !== 'loose' });
    if (tail === null) return null;
    if (tail.trim()) segments.push(tail.trim());
    return segments.length ? segments : (mode === 'strict' ? [] : null);
}

export const splitSafeChainedCommands = (cmd) => splitShellSegments(cmd, 'strict');

export function tokenizeShellSegment(seg) {
    const tokens = [];
    let cur = '', hasTok = false, quote = null;
    for (let i = 0; i < seg.length; i++) {
        const ch = seg[i];
        if (quote) {
            if (quote === '"' && ch === '\\' && i + 1 < seg.length && /[$`"\\]/.test(seg[i + 1])) cur += seg[++i];
            else if (ch === quote) quote = null;
            else cur += ch;
        } else if (ch === '\'' || ch === '"') {
            quote = ch;
            hasTok = true;
        } else if (ch === '\\' && i + 1 < seg.length) {
            cur += seg[++i];
            hasTok = true;
        } else if (/\s/.test(ch)) {
            if (hasTok) {
                tokens.push(cur);
                cur = '';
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

export function unwrapEnvCommandTokens(tokens) {
    if (!tokens || tokens[0] !== 'env') return { envCwd: null, hasEnvVars: false, rest: tokens };
    let envCwd = null, hasEnvVars = false, i = 1;
    while (i < tokens.length) {
        if (tokens[i] === '-C' && i + 1 < tokens.length) { envCwd = tokens[i + 1]; i += 2; }
        else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) { hasEnvVars = true; i++; }
        else if (tokens[i].startsWith('-')) return null;
        else break;
    }
    return { envCwd, hasEnvVars, rest: tokens.slice(i) };
}

export function unquoteCommandLine(val) {
    if (typeof val !== 'string' || !val.trim()) return null;
    const t = val.trim();
    if (t.startsWith('"') && t.endsWith('"')) {
        try {
            const p = JSON.parse(t);
            if (typeof p === 'string') return p;
        } catch { /* ignore */ }
    }
    return t;
}

export function hasPlexerOnPath() {
    const rawPath = String(process.env.PATH || '');
    if (cachedPathEnv === rawPath) return cachedPlexerPathCheck;
    const sep = process.platform === 'win32' ? ';' : ':';
    const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
    cachedPathEnv = rawPath;
    return (cachedPlexerPathCheck = rawPath.split(sep).some((dir) => dir && exts.some((ext) => existsSync(join(dir, `plexer${ext}`)))));
}

export const quoteShellToken = (tok) => (/^[A-Za-z0-9_./:=+-]+$/.test(tok) ? tok : `'${String(tok).replace(/'/g, "'\\''")}'`);
export const resolvePlexerFallbackBin = () => `${quoteShellToken(process.execPath)} ${quoteShellToken(PKG_BIN_PLEXER)}`;
export const normalizeSessionId = (sid) => (typeof sid === 'string' && sid.trim() && sid.trim() !== 'default' ? sid.trim().replace(/[^A-Za-z0-9_.-]/g, '_') : '');
const formatPlexerEnvCmd = (repoDir, argv) => `env -C ${quoteShellToken(repoDir)} ${hasPlexerOnPath() ? 'plexer' : (existsSync(PKG_BIN_PLEXER) ? resolvePlexerFallbackBin() : 'plexer')} ${argv.map(quoteShellToken).join(' ')}`;

export function parsePlexerCommandTokens(tokens, { allowAnySub = false, allowBatch = false } = {}) {
    const u = unwrapEnvCommandTokens(tokens);
    const cmd = u && !u.hasEnvVars ? u.rest : null;
    if (!cmd || cmd.length < 2) return null;
    let prefix = null, restStart = 1;
    if (cmd[0] === 'plexer') prefix = 'plexer';
    else if (cmd[0] === 'npx' && cmd[1] === 'plexer' && cmd.length >= 3) { prefix = 'npx plexer'; restStart = 2; }
    else if ((cmd[0] === 'node' || cmd[0].endsWith('/node')) && /plexer\.js$/i.test(cmd[1]) && cmd.length >= 3) {
        prefix = `${quoteShellToken(cmd[0])} ${quoteShellToken(cmd[1])}`;
        restStart = 2;
    }
    else return null;
    const sub = cmd[restStart];
    if (!PLEXER_BATCHABLE_SUBCOMMANDS.has(sub) && !(allowBatch && sub === '_batch') && !(allowAnySub && /^(?:health|build|check|version)$/i.test(sub))) return null;
    return !allowAnySub && cmd.includes('--json') ? null : { prefix, envCwd: u.envCwd, argv: cmd.slice(restStart) };
}

export function isSyncFastPlexerCommand(cmd) {
    if (typeof cmd !== 'string' || !/\bplexer(?:\.js)?\b/.test(cmd)) return false;
    const segs = splitSafeChainedCommands(cmd);
    const parsed = segs?.length === 1 ? parsePlexerCommandTokens(tokenizeShellSegment(segs[0]), { allowBatch: true }) : null;
    return Boolean(parsed?.argv?.[0] && (parsed.argv[0] === '_batch' || PLEXER_BATCHABLE_SUBCOMMANDS.has(parsed.argv[0])));
}

function parseSedArgs(tokens, requireFile) {
    const files = [], scripts = [];
    let quiet = false;
    for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === '-n' || t === '--quiet' || t === '--silent') quiet = true;
        else if ((t === '-e' || t === '-ne' || t === '-en') && i + 1 < tokens.length) {
            if (t.includes('n')) quiet = true;
            scripts.push(tokens[++i]);
        } else if (t.startsWith('-ne') && t.length > 3) { quiet = true; scripts.push(t.slice(3)); }
        else if (t.startsWith('-e') && t.length > 2) scripts.push(t.slice(2));
        else if (t.startsWith('-')) return null;
        else if (!scripts.length) scripts.push(t);
        else if (requireFile) files.push(t);
        else return null;
    }
    if (!quiet || !scripts.length || (requireFile && files.length !== 1)) return null;
    const sedRanges = [];
    for (const raw of scripts) {
        for (const rawPart of String(raw ?? '').split(';')) {
            const part = rawPart.trim();
            if (!part) continue;
            const m = /^(\d+)\s*(?:,\s*(\d+|\$))?\s*p$/.exec(part);
            if (!m) return null;
            const a = Number(m[1]), b = m[2] === '$' ? Infinity : (m[2] ? Number(m[2]) : a);
            if (!Number.isFinite(a) || a < 1 || (!Number.isFinite(b) && m[2] !== '$') || b < a) return null;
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
        out.push([a, Math.max(a, Number.isFinite(b) ? Math.min(total, b) : Math.min(total, a + DEFAULT_SHELL_CAT_MAX_LINES))]);
    }
    return out.length ? out : null;
}

function parseHeadTailArgs(tokens, prog) {
    const files = [];
    let nVal = 10, plusStart = null;
    const assign = (raw) => {
        if (prog === 'tail' && /^\+(\d+)$/.test(raw)) { plusStart = Number(raw.slice(1)); return true; }
        if (/^\d+$/.test(raw)) { nVal = Number(raw); return true; }
        return false;
    };
    for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === '-n' && i + 1 < tokens.length) { if (!assign(tokens[++i])) return null; }
        else if (/^-n(\+?\d+)$/.test(t)) { if (!assign(t.slice(2))) return null; }
        else if (/^--lines=(\+?\d+)$/.test(t)) { if (!assign(t.slice(8))) return null; }
        else if (/^-(\d+)$/.test(t)) nVal = Number(t.slice(1));
        else if (t.startsWith('-')) return null;
        else files.push(t);
    }
    return nVal > 0 ? { files, nVal, plusStart } : null;
}

function stripHarmlessStderrRedirects(raw) {
    const out = scanShellOutsideQuotes(raw, (state, s, i, ch) => {
        if (ch === '2' && s[i + 1] === '>' && (i === 0 || /[\s|;&]/.test(s[i - 1]))) {
            const m = /^2>\s*(?:\/dev\/null|&1)(?=$|[\s|;&])/.exec(s.slice(i));
            if (!m) return -1;
            state.cur += ' ';
            return i + m[0].length - 1;
        }
        if ((ch === '{' || ch === '}') && !isInsideSafeBraceTokenAt(s, i)) return -1;
        if (ch === '~' && !isSafeLeadingTildeAt(s, i)) return -1;
        return /[><`\n\r$()#&;]/.test(ch) ? -1 : null;
    });
    return out === null ? null : out.trim();
}

const SAFE_SORT_LONG = new Set(['--unique', '--reverse', '--ignore-case', '--version-sort', '--numeric-sort']);
const SAFE_SORT_SHORT_RE = /^-[urfVn]+$/;

function isHarmlessSortStage(toks) {
    if (toks[0] !== 'sort') return false;
    for (let i = 1; i < toks.length; i++) {
        const t = toks[i];
        if (!SAFE_SORT_LONG.has(t) && !SAFE_SORT_SHORT_RE.test(t)) return false;
    }
    return true;
}

function isHarmlessUniqStage(toks) {
    if (toks[0] !== 'uniq') return false;
    for (let i = 1; i < toks.length; i++) {
        const t = toks[i];
        if (t !== '-i' && t !== '--ignore-case') return false;
    }
    return true;
}

function isHarmlessWcLinesStage(toks) {
    if (toks[0] !== 'wc' || toks.length !== 2) return false;
    return toks[1] === '-l' || toks[1] === '--lines';
}

export function unwrapHarmlessShellTail(seg) {
    if (typeof seg !== 'string' || !seg.trim()) return null;
    const pipeParts = [];
    const tail = scanShellOutsideQuotes(seg.trim().replace(TRAILING_HARMLESS_OR_RE, '').trim(), (state, s, i, ch) => {
        if (ch !== '|') return null;
        if (s[i + 1] === '|') return -1;
        pipeParts.push(state.cur.trim());
        state.cur = '';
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

    let headLines = null, tailLines = null, tailPlusStart = null, sedRanges = null, sorted = false, countLines = false;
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
        } else if (toks[0] === 'sed' && !sorted) {
            const p = parseSedArgs(toks, false);
            if (!p) return null;
            sedRanges = p.sedRanges;
        } else if (toks[0] === 'head') {
            const ht = parseHeadTailArgs(toks, 'head');
            if (!ht || ht.files.length) return null;
            headLines = ht.nVal;
        } else if (toks[0] === 'tail' && !sorted) {
            const ht = parseHeadTailArgs(toks, 'tail');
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

const resolveSafeCdTarget = (curExec, rawDir) => {
    if (!curExec) return null;
    const absCd = resolve(curExec, expandLeadingHomeTilde(rawDir));
    return isLexicallyWithin(curExec, absCd) || nearestPlexerRoot(absCd)?.root ? absCd : null;
};

function resolveLeadingCdAndExecTokens(cmd, repoRoot, { allowHarmlessTail = false } = {}) {
    const segments = splitShellSegments(cmd, allowHarmlessTail ? 'explore' : 'strict');
    if (!segments?.length || segments.length > 2) return null;
    let execRepo = repoRoot ? resolve(repoRoot) : null, mainSeg = segments[0];
    if (segments.length === 2) {
        const cdToks = tokenizeShellSegment(segments[0]);
        if (!cdToks || cdToks[0] !== 'cd' || cdToks.length !== 2) return null;
        execRepo = resolveSafeCdTarget(execRepo, cdToks[1]);
        if (!execRepo) return null;
        mainSeg = segments[1];
    }
    let tailPipe = null;
    if (allowHarmlessTail) {
        const ut = unwrapHarmlessShellTail(mainSeg);
        if (!ut) return null;
        mainSeg = ut.cmd; tailPipe = ut.tailPipe;
    }
    const rawToks = tokenizeShellSegment(mainSeg);
    const u = rawToks?.length ? unwrapEnvCommandTokens(rawToks) : null;
    if (!u || u.hasEnvVars || !u.rest?.length) return null;
    if (u.envCwd) { if (!execRepo) return null; execRepo = resolve(execRepo, expandLeadingHomeTilde(u.envCwd)); }
    return { execRepo, graphRepo: execRepo ? (nearestPlexerRoot(execRepo)?.root ?? execRepo) : null, tokens: u.rest, tailPipe };
}

function resolvePathIndexedRepo(raw, execRepo) {
    const clean = expandLeadingHomeTilde(raw);
    if (!clean || clean === '-') return null;
    const base = clean.replace(/\/(?:\*\*\/)?\*\.[^/]+$/, '') || clean;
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
    cat(tokens, geminiProfile) {
        const files = [];
        for (let i = 1; i < tokens.length; i++) {
            const t = tokens[i];
            if (t === '--number' || t === '--number-nonblank' || /^-[nbu]+$/.test(t)) continue;
            if (t.startsWith('-')) return null;
            files.push(t);
        }
        if (!files.length || files.length > 5) return null;
        const cap = files.length === 1 ? DEFAULT_SHELL_CAT_MAX_LINES : 120;
        return { files, range: (total) => (geminiProfile === false && files.length === 1 && total > cap ? null : [1, Math.min(total, cap)]) };
    },
    nl(tokens) {
        const files = [];
        for (let i = 1; i < tokens.length; i++) {
            const t = tokens[i];
            if (/^-[bnvw]$/.test(t) && i + 1 < tokens.length) {
                const v = tokens[++i];
                if (!(t === '-b' ? /^[atn]$/.test(v) : t === '-n' ? /^(?:ln|rn|rz)$/.test(v) : /^\d+$/.test(v))) return null;
            } else if (/^-(?:ba|bt|bn|nln|nrn|nrz)$/.test(t) || t.startsWith('--body-numbering=') || t.startsWith('--number-format=')) continue;
            else if (t.startsWith('-')) return null;
            else files.push(t);
        }
        return files.length === 1 ? { files, range: (total) => [1, Math.min(total, DEFAULT_SHELL_CAT_MAX_LINES)] } : null;
    },
    head(tokens) {
        const ht = parseHeadTailArgs(tokens, 'head');
        return ht?.files.length === 1 ? { files: ht.files, range: (total) => [1, Math.min(total, ht.nVal)] } : null;
    },
    tail(tokens) {
        const ht = parseHeadTailArgs(tokens, 'tail');
        if (ht?.files.length !== 1) return null;
        return {
            files: ht.files,
            range: (total) => (ht.plusStart !== null
                ? (ht.plusStart > total ? null : [Math.max(1, ht.plusStart), Math.min(total, Math.max(1, ht.plusStart) + DEFAULT_SHELL_CAT_MAX_LINES - 1)])
                : [Math.max(1, total - ht.nVal + 1), total]),
        };
    },
    sed(tokens) {
        const p = parseSedArgs(tokens, true);
        return p ? { files: p.files, ranges: (total) => clampSedRanges(p.sedRanges, total) } : null;
    },
    awk(tokens) {
        if (tokens.length !== 3 || !tokens[2] || tokens[2].startsWith('-')) return null;
        const m = AWK_LINE_RANGE_RE.exec(String(tokens[1] ?? '').trim());
        if (!m || m[3] === '0') return null;
        const a = Math.max(1, Number(m[1] ?? m[3])), b = Number(m[2] ?? m[4]);
        return Number.isFinite(a) && Number.isFinite(b) && b >= a
            ? { files: [tokens[2]], range: (total) => (a > total ? null : [a, Math.min(total, b)]) }
            : null;
    },
};

function tryBuildFileSliceArgv(tokens, execRepo, graphRepo, geminiProfile = true, tailPipe = null) {
    if (tailPipe?.sorted || tailPipe?.countLines) return null;
    const prog = tokens[0];
    const spec = SLICE_PARSERS[prog === 'gawk' || prog === 'mawk' ? 'awk' : prog]?.(tokens, geminiProfile);
    if (!spec) return null;
    const expandedFiles = expandSafeBracePaths(spec.files, 5);
    if (!expandedFiles?.length || (expandedFiles.length > 1 && tailPipe)) return null;
    const effRepo = resolveSharedTargetGraphRepo(expandedFiles, execRepo, graphRepo);
    if (!effRepo || !existsSync(contextDirFor(effRepo))) return null;
    const spans = [];
    for (const f of expandedFiles) {
        if (!f || /[*?[\]]/.test(f)) return null;
        const clean = expandLeadingHomeTilde(f);
        if (!clean || clean === '-') return null;
        const absFile = resolve(execRepo, clean), rel = normalizeRelFile(relative(resolve(effRepo), absFile));
        const loaded = !isIgnoredRepoSubpath(rel) ? readTextLinesSafe(absFile) : null;
        if (!loaded?.lines.length) return null;
        const total = loaded.lines.length;
        if (tailPipe?.sedRanges) {
            if (prog !== 'cat' && prog !== 'nl') return null;
            const b = clampSedRanges(tailPipe.sedRanges, total);
            if (!b) return null;
            for (const [s, e] of b) spans.push(`${rel}:L${s}-L${e}`);
        } else if (spec.ranges) {
            const b = !tailPipe ? spec.ranges(total) : null;
            if (!b) return null;
            for (const [s, e] of b) spans.push(`${rel}:L${s}-L${e}`);
        } else {
            let bounds = (tailPipe && (prog === 'cat' || prog === 'nl')) ? [1, total] : spec.range(total);
            if (bounds && tailPipe) {
                const [s, e] = bounds;
                if (tailPipe.headLines !== null) bounds = [s, Math.min(e, s + tailPipe.headLines - 1)];
                else if (prog !== 'cat' && prog !== 'nl') bounds = null;
                else if (tailPipe.tailPlusStart !== null) bounds = tailPipe.tailPlusStart > total ? null : [Math.max(1, tailPipe.tailPlusStart), Math.min(total, Math.max(1, tailPipe.tailPlusStart) + DEFAULT_SHELL_CAT_MAX_LINES - 1)];
                else if (tailPipe.tailLines !== null) bounds = [Math.max(1, total - tailPipe.tailLines + 1), total];
            }
            if (!bounds) return null;
            spans.push(`${rel}:L${bounds[0]}-L${bounds[1]}`);
        }
    }
    return spans.length ? { argv: ['read', ...spans], graphRepo: effRepo } : null;
}

function getIndexedPathLookup(graph) {
    if (!graph) return null;
    const nodeLen = graph.nodes?.length ?? 0;
    if (graph._indexedPathLookup?.nodeLen === nodeLen) return graph._indexedPathLookup;
    const files = new Set(), fileLike = new Set(), dirs = new Set(), dirSegments = new Set();
    const record = (raw, isFile, isLike) => {
        const norm = normalizeRelFile(raw);
        if (!norm) return;
        if (isLike) fileLike.add(norm);
        if (!isFile || files.has(norm)) return;
        files.add(norm);
        const segs = norm.split('/');
        for (let k = 0; k < segs.length - 1; k++) if (segs[k]) dirSegments.add(segs[k]);
        for (let d = norm, sl = d.lastIndexOf('/'); sl > 0; d = d.slice(0, sl), sl = d.lastIndexOf('/')) {
            const dir = d.slice(0, sl);
            if (dirs.has(dir)) break;
            dirs.add(dir);
        }
    };
    if (graph._nodesByPath) {
        for (const [p, list] of graph._nodesByPath) if (Array.isArray(list)) record(p, list.some((n) => n.kind === 'file'), list.some(isFileLikeNode));
    } else {
        for (const n of graph.nodes ?? []) if (n?.path) record(n.path, n.kind === 'file', isFileLikeNode(n));
    }
    const lookup = { nodeLen, files, fileLike, dirs, dirSegments };
    Object.defineProperty(graph, '_indexedPathLookup', { value: lookup, enumerable: false, configurable: true, writable: true });
    return lookup;
}

const pathHasIndexedMatches = (graph, rel) => {
    const lk = getIndexedPathLookup(graph);
    if (!lk?.files.size) return false;
    if (!rel || rel === '.') return true;
    const n = normalizeRelFile(rel);
    return lk.files.has(n) || lk.dirs.has(n);
};

const GREP_SHORT_FIELDS = { i: 'ignoreCase', S: 'smartCase', F: 'fixed', E: 'extended', w: 'wordRegexp', l: 'filesWithMatches', c: 'countOnly', r: 'recursive', R: 'recursive' };
const ALLOWED_SHORT_GREP = new Set('rRnHhIiSFEwlcs'.split(''));
const GREP_LONG_BOOL = { '--ignore-case': 'ignoreCase', '--smart-case': 'smartCase', '--fixed-strings': 'fixed', '--extended-regexp': 'extended', '--word-regexp': 'wordRegexp', '--files-with-matches': 'filesWithMatches', '--count': 'countOnly', '--recursive': 'recursive' };
const GREP_NUM_FLAGS = [['-C', '--context', 'ctxLines'], ['-A', '--after-context', 'afterLines'], ['-B', '--before-context', 'beforeLines'], ['-m', '--max-count', 'maxCount']];
const IGNORED_GREP_LONG = new Set('--line-number --column --vimgrep --with-filename --no-filename --no-heading --heading --no-messages --line-buffered --color --color=never --color=auto --color=always'.split(' '));
const RG_TYPE_EXTS = Object.freeze({
    js: ['.js', '.jsx', '.mjs', '.cjs'],
    ts: ['.ts', '.tsx', '.mts', '.cts'],
    py: ['.py', '.pyi'],
    go: ['.go'],
    rs: ['.rs'],
    rust: ['.rs'],
    java: ['.java'],
    rb: ['.rb'],
    cs: ['.cs'],
    cpp: ['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx', '.h'],
    c: ['.c', '.h'],
    luau: ['.luau'],
    lua: ['.lua'],
    php: ['.php'],
    sh: ['.sh', '.bash', '.zsh'],
});

function tryConsumeFlagVal(tokens, idx, sf, lf) {
    const t = tokens[idx];
    if ((sf && t === sf) || (lf && t === lf)) return idx + 1 < tokens.length ? { val: tokens[idx + 1], next: idx + 2 } : { err: true };
    if (lf && t.startsWith(`${lf}=`)) return { val: t.slice(lf.length + 1), next: idx + 1 };
    if (sf && t.startsWith(sf) && t.length > sf.length) return { val: t.slice(sf.length), next: idx + 1 };
    return null;
}

function parseGrepLikeArgs(tokens) {
    let startIdx = tokens[0] === 'git' && tokens[1] === 'grep' ? 2 : (['grep', 'egrep', 'fgrep', 'rg'].includes(tokens[0]) ? 1 : -1);
    if (startIdx < 0) return null;
    const state = {
        fixed: tokens[0] === 'fgrep', ignoreCase: false, smartCase: false, extended: tokens[0] === 'egrep' || tokens[0] === 'rg',
        recursive: tokens[0] === 'rg' || startIdx === 2, wordRegexp: false, filesWithMatches: false, countOnly: false,
        ctxLines: null, beforeLines: null, afterLines: null, maxCount: null,
        patterns: [], positionals: [], globDirs: [], globExts: [], excludedDirs: [],
    };
    const parseGlob = (raw) => {
        const g = unquoteArg(raw ?? '').trim();
        if (!g || g.startsWith('!')) return false;
        const dm = /^([A-Za-z0-9_./-]+?)\/\*\*?(?:\/\*)?$/.exec(g);
        if (dm && !/[*?[\]]/.test(dm[1])) { state.globDirs.push(dm[1].replace(/^\.\//, '')); return true; }
        const em = /^(?:\*\*\/)?\*\.([A-Za-z0-9]+)$/.exec(g);
        if (!em || UNINDEXED_SEARCH_EXTS.has(`.${em[1].toLowerCase()}`)) return false;
        state.globExts.push(`.${em[1].toLowerCase()}`);
        return true;
    };
    for (let i = startIdx; i < tokens.length;) {
        const t = tokens[i];
        if (t === '--') { state.positionals.push(...tokens.slice(i + 1)); break; }
        let hit = tryConsumeFlagVal(tokens, i, '-g', '--glob') ?? tryConsumeFlagVal(tokens, i, null, '--include');
        if (hit) {
            if (hit.err || !parseGlob(hit.val)) return null;
            i = hit.next;
            continue;
        }
        hit = tryConsumeFlagVal(tokens, i, null, '--exclude-dir');
        if (hit) {
            const dir = hit.err ? '' : unquoteArg(hit.val).replace(/\/+$/, '');
            if (!dir || /[*?[\]]|\.\./.test(dir)) return null;
            state.excludedDirs.push(dir);
            i = hit.next;
            continue;
        }
        hit = tryConsumeFlagVal(tokens, i, '-t', '--type');
        if (hit) {
            const typeKey = hit.err ? '' : unquoteArg(hit.val).trim().toLowerCase();
            const mappedExts = RG_TYPE_EXTS[typeKey];
            if (!mappedExts) return null;
            for (const ex of mappedExts) state.globExts.push(ex);
            i = hit.next;
            continue;
        }
        hit = tryConsumeFlagVal(tokens, i, '-e', '--regexp');
        if (hit) {
            if (hit.err || !hit.val) return null;
            state.patterns.push(hit.val);
            i = hit.next;
            continue;
        }
        let matchedNum = false;
        for (const [sf, lf, fld] of GREP_NUM_FLAGS) {
            hit = tryConsumeFlagVal(tokens, i, sf, lf);
            if (!hit) continue;
            if (hit.err || !/^\d+$/.test(hit.val) || (fld === 'maxCount' && Number(hit.val) <= 0)) return null;
            state[fld] = Number(hit.val);
            i = hit.next;
            matchedNum = true;
            break;
        }
        if (matchedNum) continue;
        if (GREP_LONG_BOOL[t]) { state[GREP_LONG_BOOL[t]] = true; i++; }
        else if (IGNORED_GREP_LONG.has(t)) i++;
        else if (t.startsWith('--')) return null;
        else if (t.startsWith('-') && t.length > 1) {
            for (const ch of t.slice(1)) { if (!ALLOWED_SHORT_GREP.has(ch)) return null; if (GREP_SHORT_FIELDS[ch]) state[GREP_SHORT_FIELDS[ch]] = true; }
            i++;
        } else { state.positionals.push(t); i++; }
    }
    if (state.filesWithMatches && state.countOnly) return null;
    const rawPats = state.patterns.length ? state.patterns : (state.positionals.length ? [state.positionals.shift()] : []);
    if (!rawPats.length || rawPats.some((p) => !p)) return null;
    if (state.smartCase && !state.ignoreCase && rawPats.every((p) => !/[A-Z]/.test(p))) state.ignoreCase = true;
    const finalPats = [];
    for (const rawPat of rawPats) {
        const pat = !state.fixed && !state.extended ? translatePosixBreToEre(rawPat) : rawPat;
        if (!pat) return null;
        if (!state.fixed) {
            try { compileSafeUserRegex(pat, state.ignoreCase ? 'im' : 'm'); }
            catch (err) { if (err instanceof Error) return null; throw err; }
        }
        finalPats.push(pat);
    }
    return { ...state, patterns: finalPats, paths: state.positionals };
}

function collectDirectIndexedFilesForGlob(graph, relDir, dotExt, maxFiles = 96, suffixFilter = null) {
    const lk = getIndexedPathLookup(graph);
    if (!lk) return null;
    const prefix = relDir && relDir !== '.' ? `${relDir}/` : '', out = [];
    for (const rel of lk.files) {
        if (prefix && !rel.startsWith(prefix)) continue;
        if (suffixFilter ? !rel.toLowerCase().endsWith(suffixFilter) : extname(rel).toLowerCase() !== dotExt) continue;
        if (!(prefix ? rel.slice(prefix.length) : rel).includes('/')) {
            out.push(rel);
            if (out.length > maxFiles) return null;
        }
    }
    return out.length ? out.sort() : null;
}

function collectGrepTargetScopes(parsedPaths, execRepo, absGraph, graph, extraExts = [], isRecursive = false) {
    if (!parsedPaths.length) {
        const relExec = normalizeRelFile(relative(absGraph, resolve(execRepo)));
        if (relExec !== '.' && !isOutsideRelativePath(relExec)) return isIgnoredRepoSubpath(relExec) || !pathHasIndexedMatches(graph, relExec) ? null : [relExec];
        return pathHasIndexedMatches(graph, '.') ? [] : null;
    }
    const lk = getIndexedPathLookup(graph), scopes = [], globExtByDir = new Map(), nonGlobExts = new Set();
    let sawGlob = false, sawNonGlob = false;
    for (const rawPath of parsedPaths) {
        const cleanRaw = expandLeadingHomeTilde(rawPath);
        if (/[*?[\]]/.test(cleanRaw)) {
            sawGlob = true;
            const gm = /^(?:([A-Za-z0-9_./-]+?)\/)?(\*\*\/)?\*((?:\.[A-Za-z0-9_-]+)*)\.([A-Za-z0-9]+)$/.exec(cleanRaw);
            const dotExt = gm ? `.${gm[4].toLowerCase()}` : '';
            const fullSuffix = gm && gm[3] ? `${gm[3].toLowerCase()}${dotExt}` : null;
            if (!gm || UNINDEXED_SEARCH_EXTS.has(dotExt)) return null;
            const absDir = resolve(execRepo, gm[1] || '.'), relDir = normalizeRelFile(relative(absGraph, absDir)) || '.';
            if (relDir !== '.' ? (isIgnoredRepoSubpath(relDir) || !existsSync(absDir) || !pathHasIndexedMatches(graph, relDir)) : !pathHasIndexedMatches(graph, '.')) return null;
            const pfx = relDir !== '.' ? `${relDir}/` : '';
            const hasSubdirExt = Boolean(!gm[2] && !isRecursive && lk && [...lk.files].some((r) => (!pfx || r.startsWith(pfx)) && extname(r).toLowerCase() === dotExt && (pfx ? r.slice(pfx.length) : r).includes('/')));
            if (fullSuffix) {
                if (gm[2]) return null;
                const matchedFiles = collectDirectIndexedFilesForGlob(graph, relDir, dotExt, 96, fullSuffix);
                if (!matchedFiles) return null;
                scopes.push(...matchedFiles);
            } else if (hasSubdirExt) {
                const directFiles = collectDirectIndexedFilesForGlob(graph, relDir, dotExt);
                if (!directFiles) return null;
                scopes.push(...directFiles);
            } else if (relDir !== '.') scopes.push(relDir);
            (globExtByDir.get(relDir) ?? globExtByDir.set(relDir, new Set()).get(relDir)).add(dotExt);
            extraExts.push(dotExt);
        } else {
            sawNonGlob = true;
            const absP = resolve(execRepo, cleanRaw), rel = normalizeRelFile(relative(absGraph, absP));
            if (rel === '.' || rel === '') { if (!pathHasIndexedMatches(graph, '.')) return null; continue; }
            const isFile = Boolean(tryStatSync(absP)?.isFile());
            const ext = isFile ? extname(absP).toLowerCase() : '';
            const unindexed = Boolean(isFile && UNINDEXED_SEARCH_EXTS.has(ext));
            if (isIgnoredRepoSubpath(rel) || !existsSync(absP) || unindexed || !pathHasIndexedMatches(graph, rel)) return null;
            if (ext) nonGlobExts.add(ext);
            else nonGlobExts.add('*');
            scopes.push(rel);
        }
    }
    const allGlobExts = new Set([...globExtByDir.values()].flatMap((s) => [...s]));
    const mixedSafe = sawGlob && sawNonGlob && !nonGlobExts.has('*') && [...nonGlobExts].every((e) => allGlobExts.has(e));
    if ((sawGlob && sawNonGlob && !mixedSafe) || (globExtByDir.size > 1 && new Set([...globExtByDir.values()].map((s) => [...s].sort().join(','))).size > 1)) return null;
    return scopes;
}

function buildGrepArgvForRepo(repoDir, paths, parsed, combined, execRepo, getGraph, agyState, tailPipe) {
    const absGraph = resolve(repoDir);
    if (!existsSync(contextDirFor(repoDir))) return null;
    const graph = typeof getGraph === 'function' ? getGraph(repoDir) : loadGraphCached(contextDirFor(repoDir));
    const lk = graph?.nodes?.length ? getIndexedPathLookup(graph) : null;
    if (!lk) return null;
    const hasIndexedExclude = parsed.excludedDirs.some((raw) => {
        const d = normalizeRelFile(raw);
        return !d || (!SAFE_IGNORED_EXCLUDE_DIRS.has(d) && (lk.dirs.has(d) || lk.files.has(d) || lk.dirSegments.has(d)));
    });
    if (hasIndexedExclude) return null;
    const extraExts = [...parsed.globExts];
    const scopes = collectGrepTargetScopes(paths, execRepo, absGraph, graph, extraExts, parsed.recursive);
    const uniqueExts = [...new Set(extraExts)];
    if (!scopes || (uniqueExts.length && ![...lk.files].some((r) => (!scopes.length || scopes.some((s) => r === s || r.startsWith(`${s}/`))) && uniqueExts.includes(extname(r).toLowerCase())))) return null;
    const argv = ['grep'], hasDash = combined.patterns.some((p) => p.startsWith('-'));
    if (!hasDash) argv.push(...combined.patterns);
    for (const [on, fl] of [[combined.fixedMode, '--fixed'], [parsed.ignoreCase, '-i'], [parsed.wordRegexp, '-w'], [parsed.filesWithMatches, '-l'], [parsed.countOnly, '-c']]) if (on) argv.push(fl);
    for (const [v, fl] of [[parsed.ctxLines, '-C'], [parsed.beforeLines, '-B'], [parsed.afterLines, '-A'], [parsed.maxCount, '-m'], [tailPipe?.headLines ?? null, '--max-lines']]) if (v !== null) argv.push(fl, String(v));
    for (const s of new Set(scopes)) argv.push('--in', s);
    for (const ex of uniqueExts) argv.push('--ext', ex);
    if (hasDash) argv.push('--', ...combined.patterns);
    const exactKey = `cmd:${normalizeRelFile(absGraph)}:${argv.join('\0')}`;
    if (agyState?.seenSearchKeys?.length && agyState.seenSearchKeys.some((k) => typeof k === 'string' && k.replace(/\\/g, '/') === exactKey)) return null;
    return argv;
}

const appendSessionToArgv = (argv, cleanSid) => {
    if (!cleanSid) return argv;
    const dd = argv.indexOf('--');
    return dd >= 0 ? [...argv.slice(0, dd), '--session', cleanSid, ...argv.slice(dd)] : [...argv, '--session', cleanSid];
};

function resolveSearchSpec(tokens, execRepo, graphRepo, getGraph, agyState, tailPipe, { allowMultiRepo = false, cleanSid = '' } = {}) {
    if (tailPipe && (tailPipe.tailLines !== null || tailPipe.tailPlusStart !== null || tailPipe.sedRanges || tailPipe.countLines)) return null;
    const parsed = parseGrepLikeArgs(tokens);
    if (!parsed) return null;
    const rawPaths = parsed.globDirs.length ? (parsed.paths.length ? parsed.paths.filter((p) => p !== '.' && p !== './').concat(parsed.globDirs) : parsed.globDirs) : parsed.paths;
    const effPaths = expandSafeBracePaths(rawPaths);
    if (effPaths === null) return null;
    let combined = { patterns: parsed.patterns, fixedMode: parsed.fixed };
    if (parsed.patterns.length >= 2) {
        const joined = parsed.patterns.map((p) => `(?:${parsed.fixed ? escapeRegExp(p) : p})`).join('|');
        try { compileSafeUserRegex(joined, parsed.ignoreCase ? 'im' : 'm'); }
        catch (err) { if (err instanceof Error) return null; throw err; }
        combined = { patterns: [joined], fixedMode: false };
    }
    const effRepo = resolveSharedTargetGraphRepo(effPaths, execRepo, graphRepo);
    const singleArgv = effRepo ? buildGrepArgvForRepo(effRepo, effPaths, parsed, combined, execRepo, getGraph, agyState, tailPipe) : null;
    if (singleArgv) return { kind: 'single', argv: singleArgv, graphRepo: effRepo };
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
    return { kind: 'multi', cmd: parts.join(' && ') };
}

function tryRewriteGitLogCommand(tokens, execRepo = null, repoRoot = null) {
    if (tokens[0] !== 'git' || tokens[1] !== 'log') return null;
    if (tokens.some((t, i) => /^-\d+$/.test(t) || t === '-n' || t.startsWith('--max-count') || (i > 1 && tokens[i - 1] === '-n' && /^\d+$/.test(t)))) return null;
    const envPrefix = execRepo && repoRoot && resolve(execRepo) !== resolve(repoRoot) ? `env -C ${quoteShellToken(execRepo)} ` : '';
    const insertExtra = (extra) => {
        const dd = tokens.indexOf('--');
        const out = dd >= 0 ? [...tokens.slice(0, dd), ...extra, ...tokens.slice(dd)] : [...tokens, ...extra];
        return `${envPrefix}${out.map(quoteShellToken).join(' ')}`;
    };
    if (tokens.includes('-p') || tokens.includes('--patch')) return insertExtra(['-n', '3']);
    if (tokens.some((t) => /^(?:-[SG]|--(?:grep|since|after)(?:=|$)|--all$|--graph$)/.test(t))) return null;
    return insertExtra(tokens.some((t) => /^(?:--(?:oneline|stat|shortstat|numstat|name-only|name-status)$|--(?:format|pretty))/.test(t)) ? ['-n', '15'] : ['--oneline', '-n', '15']);
}

export function rewriteChainedExplorationToBatch(cmd, { repoRoot, sessionId = null, getGraph = null, agyState = null, geminiProfile = true } = {}) {
    if (typeof cmd !== 'string' || (!cmd.includes('&&') && !cmd.includes(';')) || cmd.includes('\n')) return null;
    const segments = splitShellSegments(cmd, 'explore');
    if (!segments || segments.length < 2) return null;
    let curExec = repoRoot ? resolve(repoRoot) : null, sharedRepo = null, sawRewritten = false;
    const cleanSid = normalizeSessionId(sessionId), batchItems = [];
    for (const seg of segments) {
        const ut = unwrapHarmlessShellTail(seg), rawToks = ut ? tokenizeShellSegment(ut.cmd) : null;
        if (!rawToks?.length) return null;
        if (rawToks[0] === 'cd' && rawToks.length === 2 && !ut.tailPipe) {
            curExec = resolveSafeCdTarget(curExec, rawToks[1]);
            if (!curExec) return null;
            continue;
        }
        if ((rawToks[0] === 'echo' || rawToks[0] === 'printf') && !ut.tailPipe) continue;
        const u = unwrapEnvCommandTokens(rawToks);
        if (!u || u.hasEnvVars || !u.rest?.length) return null;
        const segExec = u.envCwd ? (curExec ? resolve(curExec, expandLeadingHomeTilde(u.envCwd)) : null) : curExec;
        if (!segExec) return null;
        const segGraph = nearestPlexerRoot(segExec)?.root ?? segExec;
        const pParsed = !ut.tailPipe ? parsePlexerCommandTokens(rawToks) : null;
        let itemArgv, itemRepo;
        if (pParsed) {
            if (!existsSync(contextDirFor(segGraph)) || resolve(segExec) !== resolve(segGraph)) return null;
            const hasSess = pParsed.argv.some((a) => a === '--session' || a.startsWith('--session='));
            itemArgv = cleanSid && !hasSess ? appendSessionToArgv(pParsed.argv, cleanSid) : pParsed.argv;
            itemRepo = segGraph;
        } else {
            const built = tryBuildFileSliceArgv(u.rest, segExec, segGraph, geminiProfile, ut.tailPipe)
                ?? resolveSearchSpec(u.rest, segExec, segGraph, getGraph, agyState, ut.tailPipe);
            if (!built?.argv) return null;
            itemArgv = appendSessionToArgv(built.argv, cleanSid);
            itemRepo = built.graphRepo;
            sawRewritten = true;
        }
        const normRepo = resolve(itemRepo);
        if (sharedRepo !== null && sharedRepo !== normRepo) return null;
        sharedRepo = normRepo;
        batchItems.push(itemArgv);
    }
    if (!sawRewritten || !sharedRepo || !batchItems.length) return null;
    return batchItems.length === 1
        ? formatPlexerEnvCmd(sharedRepo, batchItems[0])
        : formatPlexerEnvCmd(sharedRepo, ['_batch', Buffer.from(JSON.stringify(batchItems), 'utf8').toString('base64url')]);
}

export function rewriteShellExplorationCommand(cmd, { repoRoot, sessionId = null, getGraph = null, agyState = null, geminiProfile = true } = {}) {
    if (typeof cmd !== 'string' || !cmd.trim() || cmd.includes('\n')) return null;
    const r = resolveLeadingCdAndExecTokens(cmd, repoRoot, { allowHarmlessTail: true });
    if (!r?.execRepo || !r.graphRepo) return null;
    const cleanSid = normalizeSessionId(sessionId);
    const slice = tryBuildFileSliceArgv(r.tokens, r.execRepo, r.graphRepo, geminiProfile, r.tailPipe);
    if (slice) return formatPlexerEnvCmd(slice.graphRepo, appendSessionToArgv(slice.argv, cleanSid));
    const search = resolveSearchSpec(r.tokens, r.execRepo, r.graphRepo, getGraph, agyState, r.tailPipe, { allowMultiRepo: true, cleanSid });
    if (search) return search.kind === 'multi' ? search.cmd : formatPlexerEnvCmd(search.graphRepo, appendSessionToArgv(search.argv, cleanSid));
    return !r.tailPipe && existsSync(contextDirFor(r.graphRepo)) ? tryRewriteGitLogCommand(r.tokens, r.execRepo, repoRoot) : null;
}

function classifyCommandSearch(cmd, repoRoot) {
    const empty = { isBroadSearch: false, searchKey: null, diffKey: null };
    const r = typeof cmd === 'string' && cmd.trim() ? resolveLeadingCdAndExecTokens(cmd, repoRoot, { allowHarmlessTail: true }) : null;
    if (!r) return empty;
    const repoKey = normalizeRelFile(resolve(r.graphRepo || repoRoot || ''));
    const tailTag = r.tailPipe
        ? `\0|${r.tailPipe.sorted ? 's' : ''}${r.tailPipe.countLines ? 'wc' : ''}:${r.tailPipe.headLines ?? ''}:${r.tailPipe.tailLines ?? ''}:${r.tailPipe.tailPlusStart ?? ''}`
        : '';
    const pParsed = parsePlexerCommandTokens(r.tokens, { allowAnySub: true });
    if (pParsed) {
        const cleanArgv = [];
        for (let i = 0; i < pParsed.argv.length; i++) {
            const a = String(pParsed.argv[i]);
            if (a === '--session' || a === '--dir') { i++; continue; }
            if (!a.startsWith('--session=') && !a.startsWith('--dir=') && a !== '--no-refresh') cleanArgv.push(a);
        }
        return { isBroadSearch: BROAD_SEARCH_SUBCOMMANDS.has(cleanArgv[0]), searchKey: DEDUP_SEARCH_SUBCOMMANDS.has(cleanArgv[0]) ? `cmd:${repoKey}:${cleanArgv.join('\0')}${tailTag}` : null, diffKey: null };
    }
    const [prog, sub] = r.tokens;
    if (prog === 'git' && sub === 'diff') return { isBroadSearch: false, searchKey: null, diffKey: `git-diff:${repoKey}:${r.tokens.slice(2).filter((t) => t !== '--no-pager').join('\0')}${tailTag}` };
    if (prog === 'git' && (sub === 'grep' || sub === 'log')) return { isBroadSearch: true, searchKey: sub === 'grep' ? `git-grep:${repoKey}:${r.tokens.slice(2).join('\0')}${tailTag}` : null, diffKey: null };
    if (/^(?:e?grep|fgrep|rg|find)$/.test(prog)) return { isBroadSearch: true, searchKey: prog === 'find' ? null : `raw-grep:${repoKey}:${r.tokens.join('\0')}${tailTag}`, diffKey: null };
    return empty;
}

function areEditTargetsSeen(agyState, relPrefix = '', repoRoot = '') {
    const targets = (agyState?.planTargetFiles?.length ? agyState.planTargetFiles : agyState?.editTargetFiles ?? []).filter(Boolean);
    if (!targets.length || !agyState?.seenSpans) return false;
    return targets.every((t) => {
        const rel = normalizeRelFile(t);
        if (repoRoot) {
            const abs = resolve(repoRoot, rel);
            if (relPrefix) invalidateSpanIfModified(agyState, `${relPrefix}${rel}`, abs);
            invalidateSpanIfModified(agyState, rel, abs);
        }
        const raw = agyState.seenSpans[relPrefix ? `${relPrefix}${rel}` : rel] ?? agyState.seenSpans[rel];
        const sorted = Array.isArray(raw) ? raw.filter((p) => Array.isArray(p) && p.length >= 2 && Number(p[0]) >= 1 && Number(p[1]) >= Number(p[0])).map((p) => [Number(p[0]), Number(p[1])]).sort((a, b) => a[0] - b[0]) : [];
        if (!sorted.length) return false;
        let covered = 0, [cs, ce] = sorted[0];
        for (let i = 1; i < sorted.length; i++) {
            if (sorted[i][0] <= ce + 1) ce = Math.max(ce, sorted[i][1]);
            else { covered += ce - cs + 1; [cs, ce] = sorted[i]; }
        }
        covered += ce - cs + 1;
        if (covered >= 15) return true;
        if (!repoRoot) return false;
        const loaded = readTextLinesSafe(resolve(repoRoot, rel));
        return Boolean(loaded?.lines.length && covered >= loaded.lines.length);
    });
}

export function trackPreEditTurn(agyState, toolName, nowMs) {
    if (!agyState || typeof agyState !== 'object') return;
    if (EDIT_TOOL_RE.test(toolName)) { agyState.editedInPrompt = true; return; }
    if (!agyState.isEditPrompt || agyState.editedInPrompt || agyState.orchestratorPhase === 'plan') return;
    if (!agyState.lastPreEditToolAtMs || Math.abs(nowMs - Number(agyState.lastPreEditToolAtMs)) > 2500) agyState.preEditToolTurns = (Number(agyState.preEditToolTurns) || 0) + 1;
    agyState.lastPreEditToolAtMs = nowMs;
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
    if (Array.isArray(agyState.blockedSearchKeys)) agyState.blockedSearchKeys = agyState.blockedSearchKeys.filter((k) => k !== key);
    if (agyState.lastBlockedSearchKey === key) agyState.lastBlockedSearchKey = null;
}

function denyOnceThenAllow(agyState, key, reason) {
    if (agyState?.lastBlockedSearchKey === key || agyState?.blockedSearchKeys?.includes(key)) {
        consumeBlockedSearchKey(agyState, key);
        return null;
    }
    recordBlockedKey(agyState, 'blockedSearchKeys', 'lastBlockedSearchKey', key);
    return { decision: 'deny', reason };
}

function resolveIndexedTargetArg(rawArg, execRepo, graphRepo, indexedSet) {
    const clean = rawArg && execRepo && graphRepo ? expandLeadingHomeTilde(rawArg).trim() : '';
    if (!clean || clean === '-' || clean.startsWith('-') || /[*?[\]]|^(?:\/tmp\/|\\tmp\\)/.test(clean)) return null;
    const rel = normalizeRelFile(relative(resolve(graphRepo), resolve(execRepo, clean)));
    return !isOutsideRelativePath(rel) && !isIgnoredRepoSubpath(rel) && indexedSet.has(rel) ? rel : null;
}

function detectShellSourceEditInSegment(tokens, execRepo, graphRepo, indexedSet, includeRedirects = false) {
    const prog = tokens?.[0];
    if (!prog) return [];
    const resTarget = (a) => resolveIndexedTargetArg(a, execRepo, graphRepo, indexedSet);
    if (prog === 'sed' || prog === 'perl') {
        const isPerl = prog === 'perl', posArgs = [];
        let inPlace = false, sawScript = false;
        for (let i = 1; i < tokens.length; i++) {
            const t = tokens[i];
            if (t === '--') { posArgs.push(...tokens.slice(i + 1)); break; }
            if (!isPerl && (t === '-n' || t === '--quiet' || t === '--silent')) return [];
            if (t === '--in-place' || t.startsWith('--in-place=') || (isPerl ? /^-[^-]*i/.test(t) : (t === '-i' || /^-(?:[A-Za-z]*i[A-Za-z]*|i.*)$/.test(t)))) {
                inPlace = true; if (isPerl && t.includes('e')) sawScript = true;
            } else if ((isPerl ? (t === '-e' || t === '-E') : (t === '-e' || t === '-f')) && i + 1 < tokens.length) {
                sawScript = true;
                i++;
            } else if (!t.startsWith('-')) {
                if (!sawScript) sawScript = true;
                else posArgs.push(t);
            }
        }
        return inPlace ? posArgs.map(resTarget).filter(Boolean) : [];
    }
    if (includeRedirects && prog === 'tee') {
        let afterDash = false;
        return tokens.slice(1).filter((t) => (t === '--' ? (afterDash = true, false) : afterDash || !t.startsWith('-'))).map(resTarget).filter(Boolean);
    }
    const isPy = prog === 'python' || prog === 'python3' || /\/python3?$/.test(prog);
    const isNode = !isPy && (prog === 'node' || /\/node$/.test(prog));
    if (!isPy && !isNode) return [];
    let code = null;
    const extraArgs = [];
    for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (code !== null) { extraArgs.push(t); continue; }
        if ((isNode && (t === '--test' || t === '--check' || t === '-c')) || (!isNode && t === '-m')) return [];
        if ((isNode ? (t === '-e' || t === '--eval') : t === '-c') && i + 1 < tokens.length) code = tokens[++i];
        else if (isNode && t.startsWith('--eval=')) code = t.slice(7);
        else if (!isNode && t.startsWith('-c') && t.length > 2) code = t.slice(2);
        else if (!t.startsWith('-')) return [];
    }
    if (!code || !(isNode ? NODE_INLINE_WRITE_RE : PY_INLINE_WRITE_RE).test(code)) return [];
    return detectInlineWriteIndexedFiles({ code, extraArgs }, isNode, {
        resolveTarget: resTarget,
        extractFallback: (c, extra) => [...new Set([...extra, ...[...c.matchAll(/(['"])((?:\\.|(?!\1).){1,240})\1/g)].map((m) => m[2])].map(resTarget).filter(Boolean))],
    });
}

export function detectShellSourceEdit(cmd, repoRoot, getGraph = null, opts = {}) {
    const includeRedirects = Boolean(opts?.includeRedirects);
    if (typeof cmd !== 'string' || !repoRoot || !(includeRedirects ? /\b(?:sed|perl|python3?|node|tee)\b|>{1,2}/ : /\b(?:sed|perl|python3?|node)\b/).test(cmd)) return null;
    const segments = splitShellSegments(cmd, 'strict') ?? splitShellSegments(cmd, 'loose') ?? [];
    if (!segments.length) return null;
    const hits = new Set(), graphCache = new Map();
    let curExec = resolve(repoRoot), activeGraphRepo = nearestPlexerRoot(curExec)?.root ?? curExec;
    const getIndexed = (gRepo) => {
        const key = resolve(gRepo);
        if (graphCache.has(key)) return graphCache.get(key);
        const set = existsSync(contextDirFor(gRepo)) ? (getIndexedPathLookup(typeof getGraph === 'function' ? getGraph(gRepo) : loadGraphCached(contextDirFor(gRepo)))?.fileLike ?? null) : null;
        graphCache.set(key, set);
        return set;
    };
    for (const seg of segments) {
        const rawToks = tokenizeShellSegment(seg);
        if (rawToks?.[0] === 'cd' && rawToks.length === 2) {
            curExec = resolve(curExec, unquoteArg(rawToks[1]));
            activeGraphRepo = nearestPlexerRoot(curExec)?.root ?? curExec;
            continue;
        }
        const u = rawToks?.length ? unwrapEnvCommandTokens(rawToks) : null;
        const segExec = u?.envCwd ? resolve(curExec, unquoteArg(u.envCwd)) : curExec;
        const segGraph = u?.envCwd ? (nearestPlexerRoot(segExec)?.root ?? segExec) : activeGraphRepo;
        const indexedSet = getIndexed(segGraph);
        if (!indexedSet?.size) continue;
        if (includeRedirects && seg.includes('>')) {
            for (const m of seg.matchAll(/(?:^|[^0-9&>])>{1,2}\s*(?!&)(?:'([^']+)'|"([^"]+)"|([^\s;&|'"<>]+))/g)) {
                const raw = m[1] ?? m[2] ?? m[3] ?? '';
                const hit = raw && raw !== '/dev/null' ? resolveIndexedTargetArg(raw, segExec, segGraph, indexedSet) : null;
                if (hit) hits.add(hit);
            }
        }
        if (u?.rest?.length) for (const rel of detectShellSourceEditInSegment(u.rest, segExec, segGraph, indexedSet, includeRedirects)) hits.add(rel);
    }
    return hits.size ? { repoKey: normalizeRelFile(resolve(activeGraphRepo)), files: [...hits].sort() } : null;
}

export function evaluateSearchAndGatePreTool({ toolName, toolArgs, effectiveCmd = null, repoRoot = '', relPrefix = '', agyState = null, geminiProfile = true, getGraph = null, isReadOnlySubagent = false, nowMs = Date.now() }) {
    if (agyState) trackPreEditTurn(agyState, toolName, nowMs);
    const isShell = /^(?:run_command|Bash|run_shell_command|shell)$/i.test(toolName);
    const rawCmd = isShell ? (effectiveCmd ?? unquoteCommandLine(toolArgs?.CommandLine ?? toolArgs?.command)) : null;
    if (geminiProfile && isShell && rawCmd && agyState) {
        const shellEdit = detectShellSourceEdit(rawCmd, repoRoot, getGraph);
        if (shellEdit) {
            const targetList = shellEdit.files.join(', ');
            const refactorHint = shellEdit.files.length >= 3
                ? ' (or `plexer rename`/`move`/`refactor` for multi-file refactors)'
                : '';
            const deny = denyOnceThenAllow(agyState, `shell-edit:${shellEdit.repoKey}:${targetList}`,
                `[plexer] Edit ${targetList} with your native edit tool${refactorHint} instead of shell scripts (or retry once if intentional batch/codegen edit).`);
            if (deny) return deny;
        }
    }
    const searchInfo = isShell ? classifyCommandSearch(rawCmd, repoRoot) : (NATIVE_BROAD_SEARCH_TOOL_RE.test(toolName)
        ? {
            isBroadSearch: true, diffKey: null,
            searchKey: `native:${toolName.toLowerCase()}:${normalizeRelFile(resolve(repoRoot || ''))}:${unquoteArg(toolArgs?.SearchDirectory ?? toolArgs?.SearchPath ?? toolArgs?.path ?? '')}:${String(toolArgs?.Query ?? toolArgs?.Pattern ?? toolArgs?.pattern ?? '')}:${Boolean(toolArgs?.MatchPerLine === false ? false : toolArgs?.IsRegex === false || toolArgs?.fixed)}`,
        }
        : { isBroadSearch: false, searchKey: null, diffKey: null });
    const turnLimit = agyState?.orchestratorPhase === 'execute' ? 3 : 6;
    if (searchInfo.isBroadSearch && !isReadOnlySubagent && !agyState?.isReadOnlySubagent && agyState?.isEditPrompt && !agyState.editedInPrompt && agyState.orchestratorPhase !== 'plan'
        && (Number(agyState.preEditToolTurns) || 0) >= turnLimit && areEditTargetsSeen(agyState, relPrefix, repoRoot)) {
        const targetPool = agyState.planTargetFiles?.length ? agyState.planTargetFiles : agyState.editTargetFiles;
        const isUnconfirmedHigh = /(?:^|[-_\s(])(?:xhigh|extra|high)(?:$|[)\s_-])/i.test(String(agyState.lastObservedModel ?? '')) && agyState.orchestratorPhase !== 'execute';
        return {
            decision: 'allow',
            additionalContext: `[plexer] Exploration budget reached (${agyState.preEditToolTurns} pre-edit turns, 0 edits) and localized target files (${targetPool.join(', ')}) are already in context. ${isUnconfirmedHigh ? 'Apply your edits (or call `exit_plan_mode` if in plan mode) now' : 'Apply your edits now'}; targeted file reads on a specific unseen file/symbol and build/test commands remain allowed.`,
        };
    }
    if (searchInfo.diffKey && agyState) {
        const curEditSeq = Number(agyState.editSeq) || 0;
        if (agyState.lastGitDiffKey === searchInfo.diffKey && Number(agyState.lastGitDiffEditSeq) === curEditSeq) {
            return denyOnceThenAllow(agyState, searchInfo.diffKey, '[plexer] No files have been modified since your previous git diff — reuse the diff already in context (or retry once to force re-running).');
        }
        agyState.lastGitDiffKey = searchInfo.diffKey;
        agyState.lastGitDiffEditSeq = curEditSeq;
        consumeBlockedSearchKey(agyState, searchInfo.diffKey);
    }
    if (searchInfo.searchKey && agyState) {
        const seen = Array.isArray(agyState.seenSearchKeys) ? agyState.seenSearchKeys : [];
        if (seen.includes(searchInfo.searchKey)) {
            return denyOnceThenAllow(agyState, searchInfo.searchKey, '[plexer] Identical search already ran earlier in this session with no intervening file edits — reuse those results directly (or retry once to force re-running).');
        }
        seen.push(searchInfo.searchKey);
        agyState.seenSearchKeys = seen.slice(-64);
        consumeBlockedSearchKey(agyState, searchInfo.searchKey);
    }
    return null;
}
