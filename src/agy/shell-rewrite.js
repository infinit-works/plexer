/**
 * Safe shell parsing, read/search/log rewriting, duplicate search/diff
 * deduplication, and Turn-6 pre-edit exploration gating shared across
 * Antigravity, Claude Code, Gemini CLI, and Codex PreToolUse hooks.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGraphCached } from '../context/graph-store.js';
import { nearestPlexerRoot } from '../graph/root.js';
import { isFileLikeNode, tryStatSync } from '../util/fs.js';
import { contextDirFor, isLexicallyWithin } from '../util/paths.js';
import { unquoteArg } from '../util/span.js';
import { normalizeRelFile, invalidateSpanIfModified } from './spans.js';

export const PKG_BIN_PLEXER = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'plexer.js');
const MAX_READ_STAT_BYTES = 256 * 1024;
const DEFAULT_SHELL_CAT_MAX_LINES = 220;
const SEEN_SEARCH_KEYS_CAP = 64;
const BLOCKED_KEYS_CAP = 16;
const PRE_EDIT_TURN_GAP_MS = 2500;
const EXPLORATION_GATE_TURN_LIMIT = 6;

export const BINARY_OR_MEDIA_EXTS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff',
    '.pdf', '.mp3', '.wav', '.ogg', '.mp4', '.mov', '.webm', '.avi',
    '.wasm', '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.bin', '.exe',
    '.so', '.dylib', '.dll', '.o', '.a', '.pyc', '.class', '.woff', '.woff2',
    '.ttf', '.otf', '.eot', '.sqlite', '.db',
]);

const PLEXER_BATCHABLE_SUBCOMMANDS = new Set([
    'read', 'view', 'ask', 'callers', 'callees', 'impact', 'skeleton', 'grep', 'map', 'blast', 'batch',
]);

const BROAD_SEARCH_SUBCOMMANDS = new Set(['grep', 'ask', 'map', 'skeleton']);
const DEDUP_SEARCH_SUBCOMMANDS = new Set(['grep', 'callers', 'callees', 'ask', 'map', 'skeleton']);
const EDIT_TOOL_RE = /^(?:edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|sed_file|Edit|MultiEdit|Write|apply_patch|replace)$/i;
const NATIVE_BROAD_SEARCH_TOOL_RE = /^(?:grep_search|Grep|find_by_name|Glob)$/i;
const SHELL_EDIT_TOOL_HINT_RE = /\b(?:sed|perl|python3?|node)\b/;
const SHELL_REDIRECT_OR_EDIT_HINT_RE = /\b(?:sed|perl|python3?|node|tee)\b|>{1,2}/;
const PY_INLINE_WRITE_RE = /(?:open\s*\([^)]*,\s*['"][wa+]|Path\s*\([^)]*\)\s*\.\s*write_(?:text|bytes)|\.write_(?:text|bytes)\s*\(|shutil\.(?:copy|move)|os\.replace\s*\()/;
const NODE_INLINE_WRITE_RE = /(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|renameSync)\s*\(/;

let cachedPathEnv = null;
let cachedPlexerPathCheck = false;

export function isIgnoredRepoSubpath(relNorm) {
    if (!relNorm || relNorm.startsWith('..') || isAbsolute(relNorm))
        return true;
    const parts = relNorm.split('/');
    if (parts.includes('node_modules') || parts.includes('.git') || parts.includes('.agents'))
        return true;
    if (parts.includes('.system_generated') || parts.includes('.gemini') || parts.includes('plexer'))
        return true;
    return false;
}

export function readTextLinesSafe(absPath, maxStatBytes = MAX_READ_STAT_BYTES) {
    let st;
    try {
        st = statSync(absPath);
    }
    catch {
        return null;
    }
    if (!st.isFile() || st.size === 0 || st.size > maxStatBytes)
        return null;
    if (BINARY_OR_MEDIA_EXTS.has(extname(absPath).toLowerCase()))
        return null;
    let buf;
    try {
        buf = readFileSync(absPath);
    }
    catch {
        return null;
    }
    const probeLen = Math.min(buf.length, 4096);
    for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0)
            return null;
    }
    const lines = buf.toString('utf8').split(/\r\n|\n/);
    if (lines.length > 1 && lines[lines.length - 1] === '')
        lines.pop();
    return { bytes: st.size, mtimeMs: st.mtimeMs, lines };
}

export function stepQuotedCommandChar(state, s, i) {
    const ch = s[i];
    const next = s[i + 1];
    if (state.quote === '"' && ch === '\\' && i + 1 < s.length) {
        state.cur += ch + s[i + 1];
        return i + 1;
    }
    if (state.quote === '"' && (ch === '`' || ch === '$')) {
        state.abort = true;
        return i;
    }
    if (ch === state.quote)
        state.quote = null;
    state.cur += ch;
    return i;
}

export function stepUnquotedCommandChar(state, s, i) {
    const ch = s[i];
    const next = s[i + 1];
    if (ch === '\'' || ch === '"') {
        state.quote = ch;
        state.cur += ch;
        return i;
    }
    if (ch === '\\' && i + 1 < s.length) {
        state.cur += ch + s[i + 1];
        return i + 1;
    }
    if (
        ch === '|' || ch === '>' || ch === '<' || ch === '`'
        || ch === '\n' || ch === '\r' || ch === '$'
        || ch === '(' || ch === ')' || ch === '{' || ch === '}'
        || ch === '~' || ch === '#'
    ) {
        state.abort = true;
        return i;
    }
    if ((ch === '&' && next === '&') || ch === ';') {
        state.segments.push(state.cur.trim());
        state.cur = '';
        return ch === '&' ? i + 1 : i;
    }
    if (ch === '&') {
        state.abort = true;
        return i;
    }
    state.cur += ch;
    return i;
}

/**
 * Split a shell command on `&&` / `;` outside quotes, aborting on pipes,
 * redirects, subshells, or background `&`.
 */
export function splitSafeChainedCommands(cmd) {
    if (typeof cmd !== 'string')
        return null;
    const s = cmd.trim();
    if (!s)
        return null;

    const state = { segments: [], cur: '', quote: null, abort: false };
    for (let i = 0; i < s.length; i++) {
        i = state.quote
            ? stepQuotedCommandChar(state, s, i)
            : stepUnquotedCommandChar(state, s, i);
        if (state.abort)
            return null;
    }
    if (state.quote)
        return null;
    if (state.cur.trim())
        state.segments.push(state.cur.trim());
    return state.segments.filter(Boolean);
}

/**
 * Tokenize one shell segment respecting quotes and backslash escapes.
 */
export function tokenizeShellSegment(seg) {
    const tokens = [];
    let cur = '';
    let hasTok = false;
    let quote = null;
    for (let i = 0; i < seg.length; i++) {
        const ch = seg[i];
        if (quote) {
            if (quote === '"' && ch === '\\' && i + 1 < seg.length && /[$`"\\]/.test(seg[i + 1])) {
                cur += seg[++i];
                continue;
            }
            if (ch === quote) {
                quote = null;
                continue;
            }
            cur += ch;
            continue;
        }
        if (ch === '\'' || ch === '"') {
            quote = ch;
            hasTok = true;
            continue;
        }
        if (ch === '\\' && i + 1 < seg.length) {
            cur += seg[++i];
            hasTok = true;
            continue;
        }
        if (/\s/.test(ch)) {
            if (hasTok) {
                tokens.push(cur);
                cur = '';
                hasTok = false;
            }
            continue;
        }
        cur += ch;
        hasTok = true;
    }
    if (quote)
        return null;
    if (hasTok)
        tokens.push(cur);
    return tokens;
}

export function unwrapEnvCommandTokens(tokens) {
    if (!tokens || tokens[0] !== 'env')
        return { envCwd: null, hasEnvVars: false, rest: tokens };
    let envCwd = null;
    let hasEnvVars = false;
    let i = 1;
    while (i < tokens.length) {
        if (tokens[i] === '-C' && i + 1 < tokens.length) {
            envCwd = tokens[i + 1];
            i += 2;
            continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) {
            hasEnvVars = true;
            i++;
            continue;
        }
        if (tokens[i].startsWith('-'))
            return null;
        break;
    }
    return { envCwd, hasEnvVars, rest: tokens.slice(i) };
}

export function unquoteCommandLine(val) {
    if (typeof val !== 'string')
        return null;
    const trimmed = val.trim();
    if (!trimmed)
        return null;
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed === 'string')
                return parsed;
        }
        catch {
            return trimmed;
        }
    }
    return trimmed;
}

export function hasPlexerOnPath() {
    const rawPath = String(process.env.PATH || '');
    if (cachedPathEnv === rawPath)
        return cachedPlexerPathCheck;
    const sep = process.platform === 'win32' ? ';' : ':';
    const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
    let found = false;
    for (const dir of rawPath.split(sep)) {
        if (!dir)
            continue;
        for (const ext of exts) {
            if (existsSync(join(dir, `plexer${ext}`))) {
                found = true;
                break;
            }
        }
        if (found)
            break;
    }
    cachedPathEnv = rawPath;
    cachedPlexerPathCheck = found;
    return found;
}

export function resolvePlexerFallbackBin() {
    return `${quoteShellToken(process.execPath)} ${quoteShellToken(PKG_BIN_PLEXER)}`;
}

export function quoteShellToken(tok) {
    if (/^[A-Za-z0-9_./:=+-]+$/.test(tok))
        return tok;
    return `'${String(tok).replace(/'/g, "'\\''")}'`;
}

export function normalizeSessionId(sessionId) {
    return typeof sessionId === 'string' && sessionId.trim() && sessionId.trim() !== 'default'
        ? sessionId.trim().replace(/[^A-Za-z0-9_.-]/g, '_')
        : '';
}

export function resolvePlexerBinPart() {
    if (hasPlexerOnPath())
        return 'plexer';
    return existsSync(PKG_BIN_PLEXER) ? resolvePlexerFallbackBin() : 'plexer';
}

export function parsePlexerCommandTokens(tokens, { allowAnySub = false, allowBatch = false } = {}) {
    const unwrapped = unwrapEnvCommandTokens(tokens);
    if (!unwrapped || unwrapped.hasEnvVars)
        return null;
    const cmdTokens = unwrapped.rest;
    if (!cmdTokens || cmdTokens.length < 2)
        return null;
    let prefix = null;
    let restStart = 1;
    if (cmdTokens[0] === 'plexer') {
        prefix = 'plexer';
    }
    else if (cmdTokens[0] === 'npx' && cmdTokens[1] === 'plexer' && cmdTokens.length >= 3) {
        prefix = 'npx plexer';
        restStart = 2;
    }
    else if ((cmdTokens[0] === 'node' || cmdTokens[0].endsWith('/node')) && /plexer\.js$/i.test(cmdTokens[1]) && cmdTokens.length >= 3) {
        const quotedBin = quoteShellToken(cmdTokens[1]);
        const quotedNode = quoteShellToken(cmdTokens[0]);
        prefix = `${quotedNode} ${quotedBin}`;
        restStart = 2;
    }
    else {
        return null;
    }
    const sub = cmdTokens[restStart];
    if (
        !PLEXER_BATCHABLE_SUBCOMMANDS.has(sub)
        && !(allowBatch && sub === '_batch')
        && !(allowAnySub && /^(?:health|build|check|version)$/i.test(sub))
    ) {
        return null;
    }
    if (!allowAnySub && cmdTokens.includes('--json'))
        return null;
    return { prefix, envCwd: unwrapped.envCwd, argv: cmdTokens.slice(restStart) };
}

export function isSyncFastPlexerCommand(cmd) {
    if (typeof cmd !== 'string' || !/\bplexer(?:\.js)?\b/.test(cmd))
        return false;
    const segments = splitSafeChainedCommands(cmd);
    if (!segments || segments.length !== 1)
        return false;
    const tokens = tokenizeShellSegment(segments[0]);
    const parsed = parsePlexerCommandTokens(tokens, { allowBatch: true });
    return Boolean(parsed?.argv?.[0] && (parsed.argv[0] === '_batch' || PLEXER_BATCHABLE_SUBCOMMANDS.has(parsed.argv[0])));
}

function resolveLeadingCdAndExecTokens(cmd, repoRoot) {
    const segments = splitSafeChainedCommands(cmd);
    if (!segments || segments.length === 0 || segments.length > 2)
        return null;
    let execRepo = repoRoot ? resolve(repoRoot) : null;
    let mainSeg = segments[0];
    if (segments.length === 2) {
        const cdTokens = tokenizeShellSegment(segments[0]);
        if (!cdTokens || cdTokens[0] !== 'cd' || cdTokens.length !== 2)
            return null;
        if (!execRepo)
            return null;
        const absCd = resolve(execRepo, unquoteArg(cdTokens[1]));
        const cdNearest = nearestPlexerRoot(absCd)?.root;
        if (!isLexicallyWithin(execRepo, absCd) && !cdNearest)
            return null;
        execRepo = absCd;
        mainSeg = segments[1];
    }
    const rawTokens = tokenizeShellSegment(mainSeg);
    if (!rawTokens || rawTokens.length === 0)
        return null;
    const unwrapped = unwrapEnvCommandTokens(rawTokens);
    if (!unwrapped || unwrapped.hasEnvVars || !unwrapped.rest?.length)
        return null;
    if (unwrapped.envCwd) {
        if (!execRepo)
            return null;
        execRepo = resolve(execRepo, unquoteArg(unwrapped.envCwd));
    }
    const graphRepo = execRepo ? (nearestPlexerRoot(execRepo)?.root ?? execRepo) : null;
    return { execRepo, graphRepo, tokens: unwrapped.rest };
}

function resolveSafeTargetInGraphRepo(rawPath, execRepo, graphRepo) {
    if (!execRepo || !graphRepo || !rawPath || /[*?[\]]/.test(rawPath))
        return null;
    const clean = unquoteArg(rawPath);
    if (!clean || clean === '-')
        return null;
    const absFile = resolve(execRepo, clean);
    const absGraph = resolve(graphRepo);
    const rel = normalizeRelFile(relative(absGraph, absFile));
    if (isIgnoredRepoSubpath(rel))
        return null;
    const loaded = readTextLinesSafe(absFile);
    if (!loaded || loaded.lines.length === 0)
        return null;
    return { absFile, rel, totalLines: loaded.lines.length };
}

function buildPlexerReadShellCmd(graphRepo, rel, startLine, endLine, cleanSid) {
    const bin = resolvePlexerBinPart();
    const sessPart = cleanSid ? ` --session ${quoteShellToken(cleanSid)}` : '';
    const span = `${rel}:L${startLine}-L${endLine}`;
    return `env -C ${quoteShellToken(graphRepo)} ${bin} read ${quoteShellToken(span)}${sessPart}`;
}

function parseCatSliceCommand(tokens, geminiProfile) {
    const files = [];
    for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === '--number' || t === '--number-nonblank' || (t.startsWith('-') && /^-[nbu]+$/.test(t))) continue;
        if (t.startsWith('-')) return null;
        files.push(t);
    }
    if (files.length === 0 || files.length > 5) return null;
    const capPerFile = files.length === 1 ? DEFAULT_SHELL_CAT_MAX_LINES : 120;
    const range = (total) => {
        // Never silently truncate single-file `cat` on Claude (>220L files like S6 queue.js).
        if (geminiProfile === false && files.length === 1 && total > capPerFile) return null;
        return [1, Math.min(total, capPerFile)];
    };
    return { files, range };
}

function parseNlSliceCommand(tokens) {
    const files = [];
    for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if ((t === '-b' || t === '-n' || t === '-v' || t === '-w') && i + 1 < tokens.length) {
            const val = tokens[++i];
            if (t === '-b' && !/^[atn]$/.test(val)) return null;
            if (t === '-n' && !/^(?:ln|rn|rz)$/.test(val)) return null;
            if ((t === '-v' || t === '-w') && !/^\d+$/.test(val)) return null;
            continue;
        }
        if (/^-(?:ba|bt|bn|nln|nrn|nrz)$/.test(t) || t.startsWith('--body-numbering=') || t.startsWith('--number-format=')) continue;
        if (t.startsWith('-')) return null;
        files.push(t);
    }
    return files.length === 1 ? { files, range: (total) => [1, Math.min(total, DEFAULT_SHELL_CAT_MAX_LINES)] } : null;
}

function stepHeadTailToken(tokens, i, prog, state) {
    const t = tokens[i];
    if (t === '-n' && i + 1 < tokens.length) {
        const raw = tokens[i + 1];
        if (prog === 'tail' && /^\+(\d+)$/.test(raw)) state.plusStart = Number(raw.slice(1));
        else if (/^\d+$/.test(raw)) state.nVal = Number(raw);
        else return -1;
        return i + 2;
    }
    if (/^--lines=(\+?\d+)$/.test(t)) {
        const raw = t.slice('--lines='.length);
        if (prog === 'tail' && raw.startsWith('+')) state.plusStart = Number(raw.slice(1));
        else state.nVal = Number(raw);
        return i + 1;
    }
    if (/^-(\d+)$/.test(t)) { state.nVal = Number(t.slice(1)); return i + 1; }
    if (t.startsWith('-')) return -1;
    state.files.push(t);
    return i + 1;
}

function parseHeadTailSliceCommand(tokens, prog) {
    const state = { files: [], nVal: 10, plusStart: null };
    for (let i = 1; i < tokens.length;) {
        const nextIdx = stepHeadTailToken(tokens, i, prog, state);
        if (nextIdx < 0) return null;
        i = nextIdx;
    }
    if (state.files.length !== 1 || state.nVal <= 0) return null;
    const range = (total) => {
        if (prog === 'head') return [1, Math.min(total, state.nVal)];
        if (state.plusStart !== null) {
            if (state.plusStart > total) return null;
            const s = Math.max(1, state.plusStart);
            return [s, Math.min(total, s + DEFAULT_SHELL_CAT_MAX_LINES - 1)];
        }
        return [Math.max(1, total - state.nVal + 1), total];
    };
    return { files: state.files, range };
}

function parseSedSliceCommand(tokens) {
    const files = [];
    let quiet = false;
    let script = null;
    for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === '-n' || t === '--quiet' || t === '--silent') quiet = true;
        else if (t === '-e' && i + 1 < tokens.length && script === null) script = tokens[++i];
        else if (t.startsWith('-')) return null;
        else if (script === null) script = t;
        else files.push(t);
    }
    if (!quiet || !script || files.length !== 1) return null;
    const m = /^(\d+)\s*(?:,\s*(\d+|\$))?\s*p$/.exec(script.trim());
    if (!m) return null;
    const reqA = Math.max(1, Number(m[1]));
    const reqB = m[2] === '$' ? Infinity : (m[2] ? Number(m[2]) : reqA);
    if (reqB < reqA) return null;
    const range = (total) => {
        if (reqA > total) return null;
        const e = Number.isFinite(reqB) ? Math.min(total, reqB) : Math.min(total, reqA + DEFAULT_SHELL_CAT_MAX_LINES);
        return [reqA, Math.max(reqA, e)];
    };
    return { files, range };
}

function tryRewriteFileSliceCommand(tokens, execRepo, graphRepo, cleanSid, geminiProfile = true) {
    const prog = tokens[0];
    let spec = null;
    if (prog === 'cat') spec = parseCatSliceCommand(tokens, geminiProfile);
    else if (prog === 'nl') spec = parseNlSliceCommand(tokens);
    else if (prog === 'head' || prog === 'tail') spec = parseHeadTailSliceCommand(tokens, prog);
    else if (prog === 'sed') spec = parseSedSliceCommand(tokens);
    if (!spec) return null;

    if (spec.files.length === 1) {
        const target = resolveSafeTargetInGraphRepo(spec.files[0], execRepo, graphRepo);
        if (!target) return null;
        const bounds = spec.range(target.totalLines);
        return bounds ? buildPlexerReadShellCmd(graphRepo, target.rel, bounds[0], bounds[1], cleanSid) : null;
    }
    const spanArgs = [];
    for (const f of spec.files) {
        const target = resolveSafeTargetInGraphRepo(f, execRepo, graphRepo);
        const bounds = target ? spec.range(target.totalLines) : null;
        if (!bounds) return null;
        spanArgs.push(quoteShellToken(`${target.rel}:L${bounds[0]}-L${bounds[1]}`));
    }
    const bin = resolvePlexerBinPart();
    const sessPart = cleanSid ? ` --session ${quoteShellToken(cleanSid)}` : '';
    return `env -C ${quoteShellToken(graphRepo)} ${bin} read ${spanArgs.join(' ')}${sessPart}`;
}

const UNSAFE_GREP_FLAGS = new Set([
    'v', 'l', 'L', 'c', 'o', 'q', 'w', 'x', 'A', 'B', 'm', 'f', 'g', 't', 'P',
]);
const ALLOWED_SHORT_GREP_FLAGS = new Set(['r', 'R', 'n', 'H', 'h', 'I', 'i', 'F', 'E']);

const UNINDEXED_SEARCH_EXTS = new Set([
    '.json', '.jsonc', '.sh', '.bash', '.zsh', '.md', '.mdx', '.yaml', '.yml',
    '.toml', '.ini', '.cfg', '.conf', '.txt', '.csv', '.tsv', '.lock', '.xml',
    '.svg', '.html', '.htm', '.css', '.scss', '.less', '.sql', '.env', '.pbtxt',
    '.proto', '.dockerfile',
]);

function getIndexedPathLookup(graph) {
    if (!graph) return null;
    if (graph._indexedPathLookup && graph._indexedPathLookup.nodeLen === (graph.nodes?.length ?? 0)) {
        return graph._indexedPathLookup;
    }
    const files = new Set();
    const dirs = new Set();
    const addPath = (raw) => {
        const norm = normalizeRelFile(raw);
        if (!norm) return;
        files.add(norm);
        let slash = norm.lastIndexOf('/');
        while (slash > 0) {
            const dir = norm.slice(0, slash);
            if (dirs.has(dir)) break;
            dirs.add(dir);
            slash = dir.lastIndexOf('/');
        }
    };
    if (graph._nodesByPath) {
        for (const [p, list] of graph._nodesByPath) {
            if (Array.isArray(list) && list.some((n) => n.kind === 'file')) addPath(p);
        }
    } else {
        for (const n of graph.nodes ?? []) {
            if (n?.path && n.kind === 'file') addPath(n.path);
        }
    }
    const lookup = { nodeLen: graph.nodes?.length ?? 0, files, dirs };
    Object.defineProperty(graph, '_indexedPathLookup', { value: lookup, enumerable: false, configurable: true, writable: true });
    return lookup;
}

function pathHasIndexedMatches(graph, rel) {
    const lookup = getIndexedPathLookup(graph);
    if (!lookup || lookup.files.size === 0) return false;
    if (!rel || rel === '.') return lookup.files.size > 0;
    const norm = normalizeRelFile(rel);
    return lookup.files.has(norm) || lookup.dirs.has(norm);
}

function isExplicitUnindexedFileTarget(absP) {
    const st = tryStatSync(absP);
    return Boolean(st?.isFile() && UNINDEXED_SEARCH_EXTS.has(extname(absP).toLowerCase()));
}

function applyShortGrepFlags(flagStr, state) {
    for (const ch of flagStr) {
        if (UNSAFE_GREP_FLAGS.has(ch) || !ALLOWED_SHORT_GREP_FLAGS.has(ch)) return false;
        if (ch === 'i') state.ignoreCase = true;
        if (ch === 'F') state.fixed = true;
        if (ch === 'E') state.extended = true;
    }
    return true;
}

const IGNORED_GREP_LONG_FLAGS = new Set(['--recursive', '--line-number', '--with-filename', '--no-filename', '--no-heading']);

function parseGrepGlobValue(rawGlob, state) {
    const glob = unquoteArg(rawGlob ?? '').trim();
    if (!glob || glob.startsWith('!')) return false;
    const dirMatch = /^([A-Za-z0-9_./-]+?)\/\*\*?(?:\/\*)?$/.exec(glob);
    if (dirMatch && !/[*?[\]]/.test(dirMatch[1])) {
        state.globDirs.push(dirMatch[1].replace(/^\.\//, ''));
        return true;
    }
    const extMatch = /^(?:\*\*\/)?\*\.([A-Za-z0-9]+)$/.exec(glob);
    if (extMatch) {
        const dotExt = `.${extMatch[1].toLowerCase()}`;
        if (UNINDEXED_SEARCH_EXTS.has(dotExt)) return false;
        state.globExts.push(dotExt);
        return true;
    }
    return false;
}

function tryParseGrepGlobToken(tokens, idx, state) {
    const t = tokens[idx];
    if (t === '-g' || t === '--glob') {
        if (idx + 1 >= tokens.length) return -1;
        return parseGrepGlobValue(tokens[idx + 1], state) ? idx + 2 : -1;
    }
    if (t.startsWith('--glob=')) return parseGrepGlobValue(t.slice('--glob='.length), state) ? idx + 1 : -1;
    if (t.startsWith('-g') && t.length > 2) return parseGrepGlobValue(t.slice(2), state) ? idx + 1 : -1;
    return null;
}

function tryParseGrepSimpleFlag(tokens, idx, state) {
    const t = tokens[idx];
    if (t === '-i' || t === '--ignore-case') { state.ignoreCase = true; return idx + 1; }
    if (t === '-F' || t === '--fixed-strings') { state.fixed = true; return idx + 1; }
    if (t === '-E' || t === '--extended-regexp') { state.extended = true; return idx + 1; }
    if ((t === '-e' || t === '--regexp') && idx + 1 < tokens.length) { state.patterns.push(tokens[idx + 1]); return idx + 2; }
    if (t === '-C' && idx + 1 < tokens.length && /^\d+$/.test(tokens[idx + 1])) { state.ctxLines = Number(tokens[idx + 1]); return idx + 2; }
    if (/^--context=(\d+)$/.test(t)) { state.ctxLines = Number(t.split('=')[1]); return idx + 1; }
    if (IGNORED_GREP_LONG_FLAGS.has(t)) return idx + 1;
    return null;
}

function parseGrepToken(tokens, idx, state) {
    const t = tokens[idx];
    if (t === '--') {
        for (let j = idx + 1; j < tokens.length; j++) state.positionals.push(tokens[j]);
        return tokens.length;
    }
    const globNext = tryParseGrepGlobToken(tokens, idx, state);
    if (globNext !== null) return globNext;
    const flagNext = tryParseGrepSimpleFlag(tokens, idx, state);
    if (flagNext !== null) return flagNext;
    if (t.startsWith('--')) return -1;
    if (t.startsWith('-') && t.length > 1) return applyShortGrepFlags(t.slice(1), state) ? idx + 1 : -1;
    state.positionals.push(t);
    return idx + 1;
}

function parseGrepLikeArgs(tokens) {
    let startIdx = 1;
    if (tokens[0] === 'git' && tokens[1] === 'grep') startIdx = 2;
    else if (tokens[0] !== 'grep' && tokens[0] !== 'egrep' && tokens[0] !== 'fgrep' && tokens[0] !== 'rg') return null;

    const state = {
        fixed: tokens[0] === 'fgrep',
        ignoreCase: false,
        extended: tokens[0] === 'egrep' || tokens[0] === 'rg',
        ctxLines: null,
        patterns: [],
        positionals: [],
        globDirs: [],
        globExts: [],
    };
    for (let i = startIdx; i < tokens.length;) {
        const nextIdx = parseGrepToken(tokens, i, state);
        if (nextIdx < 0) return null;
        i = nextIdx;
    }
    const pat = state.patterns.length > 0 ? state.patterns : (state.positionals.length > 0 ? [state.positionals.shift()] : []);
    if (pat.length !== 1 || !pat[0]) return null;
    // POSIX BRE (plain grep / git grep without -E/-F) uses different escaping for | ( ) + ? { }.
    if (!state.fixed && !state.extended && /[\\()|?+{}]/.test(pat[0])) return null;
    return {
        pattern: pat[0],
        paths: state.positionals,
        globDirs: state.globDirs,
        globExts: state.globExts,
        fixed: state.fixed,
        ignoreCase: state.ignoreCase,
        ctxLines: state.ctxLines,
    };
}

function scopeMatchesAllGlobExts(graph, scopes, globExts) {
    if (!Array.isArray(globExts) || globExts.length === 0) return true;
    const extSet = new Set(globExts);
    const lookup = getIndexedPathLookup(graph);
    if (!lookup || lookup.files.size === 0) return false;
    let matchedCount = 0;
    for (const rel of lookup.files) {
        const inScope = scopes.length === 0 || scopes.some((s) => rel === s || rel.startsWith(`${s}/`));
        if (!inScope) continue;
        if (!extSet.has(extname(rel).toLowerCase())) return false;
        matchedCount++;
    }
    return matchedCount > 0;
}

function hasAlreadyRanPlexerGrep(agyState, absGraph, pattern) {
    const seen = agyState?.seenSearchKeys;
    if (!Array.isArray(seen) || seen.length === 0) return false;
    const repoKey = normalizeRelFile(resolve(absGraph));
    const prefix = `cmd:${repoKey}:grep\0`;
    for (const key of seen) {
        if (typeof key !== 'string' || !key.startsWith(prefix)) continue;
        const parts = key.slice(prefix.length).split('\0');
        if (parts.includes(pattern)) return true;
    }
    return false;
}

function collectGrepTargetScopes(parsedPaths, execRepo, graphRepo, absGraph, graph) {
    const scopes = [];
    if (parsedPaths.length === 0) {
        const absExec = resolve(execRepo);
        const relExec = normalizeRelFile(relative(absGraph, absExec));
        if (relExec && relExec !== '.' && !relExec.startsWith('..')) {
            if (isIgnoredRepoSubpath(relExec) || !pathHasIndexedMatches(graph, relExec))
                return null;
            scopes.push(relExec);
        } else if (!pathHasIndexedMatches(graph, '.')) {
            return null;
        }
        return scopes;
    }
    for (const rawPath of parsedPaths) {
        if (/[*?[\]]/.test(rawPath)) return null;
        const absP = resolve(execRepo, unquoteArg(rawPath));
        const rel = normalizeRelFile(relative(absGraph, absP));
        if (rel === '.' || rel === '') {
            if (!pathHasIndexedMatches(graph, '.')) return null;
            continue;
        }
        if (isIgnoredRepoSubpath(rel) || !existsSync(absP) || isExplicitUnindexedFileTarget(absP) || !pathHasIndexedMatches(graph, rel))
            return null;
        scopes.push(rel);
    }
    return scopes;
}

function tryRewriteSearchCommand(tokens, execRepo, graphRepo, cleanSid, getGraph, agyState = null) {
    const parsed = parseGrepLikeArgs(tokens);
    if (!parsed) return null;
    const absGraph = resolve(graphRepo);
    if (hasAlreadyRanPlexerGrep(agyState, absGraph, parsed.pattern)) return null;
    const graph = typeof getGraph === 'function' ? getGraph(graphRepo) : loadGraphCached(contextDirFor(graphRepo));
    if (!graph?.nodes?.length) return null;
    const effectivePaths = parsed.globDirs.length > 0
        ? (parsed.paths.length > 0 ? parsed.paths.filter((p) => p !== '.' && p !== './').concat(parsed.globDirs) : parsed.globDirs)
        : parsed.paths;
    const scopes = collectGrepTargetScopes(effectivePaths, execRepo, graphRepo, absGraph, graph);
    if (!scopes || !scopeMatchesAllGlobExts(graph, scopes, parsed.globExts)) return null;

    const bin = resolvePlexerBinPart();
    const parts = [`env -C ${quoteShellToken(graphRepo)} ${bin} grep ${quoteShellToken(parsed.pattern)}`];
    if (parsed.fixed) parts.push('--fixed');
    if (parsed.ignoreCase) parts.push('-i');
    if (parsed.ctxLines !== null) parts.push(`-C ${parsed.ctxLines}`);
    for (const s of [...new Set(scopes)]) parts.push(`--in ${quoteShellToken(s)}`);
    if (cleanSid) parts.push(`--session ${quoteShellToken(cleanSid)}`);
    return parts.join(' ');
}

function tryRewriteGitLogCommand(tokens, execRepo = null, repoRoot = null) {
    if (tokens[0] !== 'git' || tokens[1] !== 'log')
        return null;
    const hasBound = tokens.some((t, idx) =>
        /^-\d+$/.test(t) || t === '-n' || t.startsWith('--max-count')
        || (idx > 1 && tokens[idx - 1] === '-n' && /^\d+$/.test(t)),
    );
    if (hasBound)
        return null;
    const envPrefix = execRepo && repoRoot && resolve(execRepo) !== resolve(repoRoot)
        ? `env -C ${quoteShellToken(execRepo)} `
        : '';
    const hasPatch = tokens.includes('-p') || tokens.includes('--patch');
    if (hasPatch) {
        const dashDash = tokens.indexOf('--');
        const out = dashDash >= 0
            ? [...tokens.slice(0, dashDash), '-n', '3', ...tokens.slice(dashDash)]
            : [...tokens, '-n', '3'];
        return `${envPrefix}${out.map(quoteShellToken).join(' ')}`;
    }
    const skipUnbounded = tokens.some((t) =>
        t === '-S' || t === '-G' || t.startsWith('-S') || t.startsWith('-G')
        || t === '--grep' || t.startsWith('--grep=')
        || t === '--since' || t.startsWith('--since=')
        || t === '--after' || t.startsWith('--after=')
        || t === '--all' || t === '--graph',
    );
    if (skipUnbounded)
        return null;
    const hasFmt = tokens.some((t) =>
        t === '--oneline' || t === '--stat' || t === '--shortstat' || t === '--numstat'
        || t === '--name-only' || t === '--name-status'
        || t.startsWith('--format') || t.startsWith('--pretty'),
    );
    const extra = hasFmt ? ['-n', '15'] : ['--oneline', '-n', '15'];
    const dashDash = tokens.indexOf('--');
    const out = dashDash >= 0
        ? [...tokens.slice(0, dashDash), ...extra, ...tokens.slice(dashDash)]
        : [...tokens, ...extra];
    return `${envPrefix}${out.map(quoteShellToken).join(' ')}`;
}

/**
 * Rewrite standalone shell file-reads (`cat`/`head`/`tail`/`sed -n`),
 * repo grep searches (`grep`/`rg`/`git grep`), and unbounded `git log -p`
 * into compact, `seenSpans`-aware `plexer` invocations when safe.
 */
export function rewriteShellExplorationCommand(cmd, { repoRoot, sessionId = null, getGraph = null, agyState = null, geminiProfile = true } = {}) {
    if (typeof cmd !== 'string' || !cmd.trim() || cmd.includes('\n'))
        return null;
    const resolved = resolveLeadingCdAndExecTokens(cmd, repoRoot);
    if (!resolved || !resolved.execRepo || !resolved.graphRepo || !existsSync(contextDirFor(resolved.graphRepo)))
        return null;
    const cleanSid = normalizeSessionId(sessionId);
    const { execRepo, graphRepo, tokens } = resolved;
    return (
        tryRewriteFileSliceCommand(tokens, execRepo, graphRepo, cleanSid, geminiProfile)
        ?? tryRewriteSearchCommand(tokens, execRepo, graphRepo, cleanSid, getGraph, agyState)
        ?? tryRewriteGitLogCommand(tokens, execRepo, repoRoot)
    );
}

function stripPlexerSessionAndDir(argv) {
    const out = [];
    for (let i = 0; i < argv.length; i++) {
        const a = String(argv[i]);
        if (a === '--session' || a === '--dir') { i++; continue; }
        if (a.startsWith('--session=') || a.startsWith('--dir=') || a === '--no-refresh') continue;
        out.push(a);
    }
    return out;
}

function classifyCommandSearch(cmd, repoRoot) {
    if (typeof cmd !== 'string' || !cmd.trim())
        return { isBroadSearch: false, searchKey: null, diffKey: null };
    const resolved = resolveLeadingCdAndExecTokens(cmd, repoRoot);
    if (!resolved)
        return { isBroadSearch: false, searchKey: null, diffKey: null };
    const { graphRepo, tokens } = resolved;
    const repoKey = normalizeRelFile(resolve(graphRepo || repoRoot || ''));

    const pParsed = parsePlexerCommandTokens(tokens, { allowAnySub: true });
    if (pParsed) {
        const cleanArgv = stripPlexerSessionAndDir(pParsed.argv);
        const sub = cleanArgv[0];
        return {
            isBroadSearch: BROAD_SEARCH_SUBCOMMANDS.has(sub),
            searchKey: DEDUP_SEARCH_SUBCOMMANDS.has(sub) ? `cmd:${repoKey}:${cleanArgv.join('\0')}` : null,
            diffKey: null,
        };
    }

    const prog = tokens[0];
    if (prog === 'git' && tokens[1] === 'diff') {
        const norm = tokens.slice(2).filter((t) => t !== '--no-pager').join('\0');
        return { isBroadSearch: false, searchKey: null, diffKey: `git-diff:${repoKey}:${norm}` };
    }
    if (prog === 'git' && (tokens[1] === 'grep' || tokens[1] === 'log')) {
        return {
            isBroadSearch: true,
            searchKey: tokens[1] === 'grep' ? `git-grep:${repoKey}:${tokens.slice(2).join('\0')}` : null,
            diffKey: null,
        };
    }
    if (/^(?:e?grep|fgrep|rg|find)$/.test(prog)) {
        return {
            isBroadSearch: true,
            searchKey: prog === 'find' ? null : `raw-grep:${repoKey}:${tokens.join('\0')}`,
            diffKey: null,
        };
    }
    return { isBroadSearch: false, searchKey: null, diffKey: null };
}

function classifyNativeSearch(toolName, toolArgs, repoRoot) {
    if (!NATIVE_BROAD_SEARCH_TOOL_RE.test(toolName))
        return { isBroadSearch: false, searchKey: null };
    const repoKey = normalizeRelFile(resolve(repoRoot || ''));
    const rawTarget = unquoteArg(toolArgs?.SearchDirectory ?? toolArgs?.SearchPath ?? toolArgs?.path ?? '');
    const pat = String(toolArgs?.Query ?? toolArgs?.Pattern ?? toolArgs?.pattern ?? '');
    const fixed = Boolean(toolArgs?.MatchPerLine === false ? false : toolArgs?.IsRegex === false || toolArgs?.fixed);
    return {
        isBroadSearch: true,
        searchKey: `native:${toolName.toLowerCase()}:${repoKey}:${rawTarget}:${pat}:${fixed}`,
    };
}

function countCoveredLines(intervals) {
    if (!intervals.length) return 0;
    const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
    let total = 0;
    let [curS, curE] = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
        const [s, e] = sorted[i];
        if (s <= curE + 1) curE = Math.max(curE, e);
        else { total += curE - curS + 1; curS = s; curE = e; }
    }
    return total + (curE - curS + 1);
}

function getExactOrPrefixedIntervals(seenSpans, rel, relPrefix = '') {
    if (!seenSpans || typeof seenSpans !== 'object' || !rel) return [];
    const key = relPrefix ? `${relPrefix}${rel}` : rel;
    const direct = seenSpans[key] ?? seenSpans[rel];
    if (Array.isArray(direct) && direct.length > 0) {
        return direct.filter((p) => Array.isArray(p) && p.length >= 2 && Number(p[1]) >= Number(p[0]) && Number(p[0]) >= 1)
            .map((p) => [Number(p[0]), Number(p[1])]);
    }
    return [];
}

function areEditTargetsSeen(agyState, relPrefix = '', repoRoot = '') {
    const rawTargets = Array.isArray(agyState?.planTargetFiles) && agyState.planTargetFiles.length > 0
        ? agyState.planTargetFiles
        : (Array.isArray(agyState?.editTargetFiles) ? agyState.editTargetFiles : []);
    const targets = rawTargets.filter(Boolean);
    if (targets.length === 0 || !agyState?.seenSpans)
        return false;
    return targets.every((t) => {
        const rel = normalizeRelFile(t);
        if (repoRoot) {
            const absTarget = resolve(repoRoot, rel);
            if (relPrefix) invalidateSpanIfModified(agyState, `${relPrefix}${rel}`, absTarget);
            invalidateSpanIfModified(agyState, rel, absTarget);
        }
        const intervals = getExactOrPrefixedIntervals(agyState.seenSpans, rel, relPrefix);
        const covered = countCoveredLines(intervals);
        if (covered >= 15) return true;
        if (covered > 0 && repoRoot) {
            const loaded = readTextLinesSafe(resolve(repoRoot, rel));
            if (loaded && loaded.lines.length > 0 && covered >= loaded.lines.length) return true;
        }
        return false;
    });
}

export function trackPreEditTurn(agyState, toolName, nowMs) {
    if (!agyState || typeof agyState !== 'object')
        return;
    if (EDIT_TOOL_RE.test(toolName)) {
        agyState.editedInPrompt = true;
        return;
    }
    if (!agyState.isEditPrompt || agyState.editedInPrompt || agyState.orchestratorPhase === 'plan')
        return;
    const prev = Number(agyState.lastPreEditToolAtMs) || 0;
    if (!prev || Math.abs(nowMs - prev) > PRE_EDIT_TURN_GAP_MS) {
        agyState.preEditToolTurns = (Number(agyState.preEditToolTurns) || 0) + 1;
    }
    agyState.lastPreEditToolAtMs = nowMs;
}

function hasBlockedSearchKey(agyState, key) {
    if (!agyState || !key) return false;
    if (Array.isArray(agyState.blockedSearchKeys) && agyState.blockedSearchKeys.includes(key)) return true;
    return agyState.lastBlockedSearchKey === key;
}

function consumeBlockedSearchKey(agyState, key) {
    if (!agyState) return;
    if (Array.isArray(agyState.blockedSearchKeys)) {
        agyState.blockedSearchKeys = agyState.blockedSearchKeys.filter((k) => k !== key);
    }
    if (agyState.lastBlockedSearchKey === key) agyState.lastBlockedSearchKey = null;
}

export function recordBlockedKey(agyState, listKey, lastKey, value) {
    if (!agyState || !value) return;
    const list = Array.isArray(agyState[listKey])
        ? agyState[listKey].filter((k) => k !== value)
        : [];
    list.push(value);
    if (list.length > BLOCKED_KEYS_CAP) list.splice(0, list.length - BLOCKED_KEYS_CAP);
    agyState[listKey] = list;
    agyState[lastKey] = value;
}

function recordBlockedSearchKey(agyState, key) {
    recordBlockedKey(agyState, 'blockedSearchKeys', 'lastBlockedSearchKey', key);
}

function checkDuplicateKey(agyState, key, reason) {
    if (!key || !agyState)
        return null;
    const seen = Array.isArray(agyState.seenSearchKeys) ? agyState.seenSearchKeys : [];
    if (seen.includes(key)) {
        if (hasBlockedSearchKey(agyState, key)) {
            consumeBlockedSearchKey(agyState, key);
            return null;
        }
        recordBlockedSearchKey(agyState, key);
        return { decision: 'deny', reason };
    }
    seen.push(key);
    if (seen.length > SEEN_SEARCH_KEYS_CAP)
        seen.splice(0, seen.length - SEEN_SEARCH_KEYS_CAP);
    agyState.seenSearchKeys = seen;
    consumeBlockedSearchKey(agyState, key);
    return null;
}

function collectIndexedFileSet(graph) {
    const out = new Set();
    if (!graph) return out;
    if (graph._nodesByPath) {
        for (const [p, list] of graph._nodesByPath) {
            if (!Array.isArray(list) || !list.some((n) => isFileLikeNode(n))) continue;
            const norm = normalizeRelFile(p);
            if (norm) out.add(norm);
        }
        return out;
    }
    for (const n of graph.nodes ?? []) {
        if (n?.path && isFileLikeNode(n)) {
            const norm = normalizeRelFile(n.path);
            if (norm) out.add(norm);
        }
    }
    return out;
}

function resolveIndexedTargetArg(rawArg, execRepo, graphRepo, indexedSet) {
    if (!rawArg || !execRepo || !graphRepo) return null;
    const clean = unquoteArg(rawArg).trim();
    if (!clean || clean === '-' || clean.startsWith('-') || /[*?[\]]/.test(clean)) return null;
    if (/^(?:\/tmp\/|\\tmp\\)/.test(clean)) return null;
    const absTarget = resolve(execRepo, clean);
    const rel = normalizeRelFile(relative(resolve(graphRepo), absTarget));
    if (!rel || rel.startsWith('..') || isIgnoredRepoSubpath(rel)) return null;
    return indexedSet.has(rel) ? rel : null;
}

function extractInlineStringsAndPaths(code, extraArgs, execRepo, graphRepo, indexedSet) {
    const found = new Set();
    const candidates = [...extraArgs];
    const strRe = /(['"])((?:\\.|(?!\1).){1,240})\1/g;
    for (const m of code.matchAll(strRe)) {
        candidates.push(m[2]);
    }
    for (const c of candidates) {
        const hit = resolveIndexedTargetArg(c, execRepo, graphRepo, indexedSet);
        if (hit) found.add(hit);
    }
    return [...found];
}

function stepLooseShellChar(cmd, i, state) {
    const ch = cmd[i];
    const next = cmd[i + 1];
    if (state.quote) {
        if (state.quote === '"' && ch === '\\' && i + 1 < cmd.length) {
            state.cur += ch + cmd[i + 1];
            return i + 2;
        }
        if (ch === state.quote) state.quote = null;
        state.cur += ch;
        return i + 1;
    }
    if (ch === '\'' || ch === '"') {
        state.quote = ch;
        state.cur += ch;
        return i + 1;
    }
    if ((ch === '&' && next === '&') || ch === ';' || ch === '|' || ch === '\n') {
        if (state.cur.trim()) state.out.push(state.cur.trim());
        state.cur = '';
        return (ch === '&' || next === '|') ? i + 2 : i + 1;
    }
    state.cur += ch;
    return i + 1;
}

function splitLooseShellSegments(cmd) {
    const safe = splitSafeChainedCommands(cmd);
    if (safe) return safe;
    const state = { out: [], cur: '', quote: null };
    for (let i = 0; i < cmd.length;) i = stepLooseShellChar(cmd, i, state);
    if (state.cur.trim()) state.out.push(state.cur.trim());
    return state.out;
}

function stepSedOrPerlToken(tokens, i, isPerl, state) {
    const t = tokens[i];
    if (t === '--') { state.posArgs.push(...tokens.slice(i + 1)); return tokens.length; }
    if (!isPerl && (t === '-n' || t === '--quiet' || t === '--silent')) return -1;
    const isInPlaceFlag = t === '--in-place' || t.startsWith('--in-place=')
        || (isPerl ? /^-[^-]*i/.test(t) : (t === '-i' || /^-(?:[A-Za-z]*i[A-Za-z]*|i.*)$/.test(t)));
    if (isInPlaceFlag) {
        state.inPlace = true;
        if (isPerl && t.includes('e')) state.sawScript = true;
        return i + 1;
    }
    const isScriptFlag = isPerl ? (t === '-e' || t === '-E') : (t === '-e' || t === '-f');
    if (isScriptFlag && i + 1 < tokens.length) { state.sawScript = true; return i + 2; }
    if (t.startsWith('-')) return i + 1;
    if (!state.sawScript) { state.sawScript = true; return i + 1; }
    state.posArgs.push(t);
    return i + 1;
}

function detectSedOrPerlInPlaceTargets(tokens, isPerl, execRepo, graphRepo, indexedSet) {
    const state = { inPlace: false, sawScript: false, posArgs: [] };
    for (let i = 1; i < tokens.length;) {
        const nextIdx = stepSedOrPerlToken(tokens, i, isPerl, state);
        if (nextIdx < 0) return [];
        i = nextIdx;
    }
    return state.inPlace ? state.posArgs.map((a) => resolveIndexedTargetArg(a, execRepo, graphRepo, indexedSet)).filter(Boolean) : [];
}

function stepInlineInterpreterToken(tokens, i, isNode, state) {
    const t = tokens[i];
    if (state.code !== null) { state.extraArgs.push(t); return i + 1; }
    if (isNode && (t === '--test' || t === '--check' || t === '-c')) return -1;
    if (!isNode && t === '-m') return -1;
    const nextCodeFlag = isNode ? (t === '-e' || t === '--eval') : t === '-c';
    if (nextCodeFlag && i + 1 < tokens.length) { state.code = tokens[i + 1]; return i + 2; }
    if (isNode && t.startsWith('--eval=')) { state.code = t.slice('--eval='.length); return i + 1; }
    if (!isNode && t.startsWith('-c') && t.length > 2) { state.code = t.slice(2); return i + 1; }
    return t.startsWith('-') ? i + 1 : -1;
}

function extractInlineInterpreterCode(tokens, isNode) {
    const state = { code: null, extraArgs: [] };
    for (let i = 1; i < tokens.length;) {
        const nextIdx = stepInlineInterpreterToken(tokens, i, isNode, state);
        if (nextIdx < 0) return null;
        i = nextIdx;
    }
    return state.code ? { code: state.code, extraArgs: state.extraArgs } : null;
}

function extractRedirectTargetsFromSegment(seg, execRepo, graphRepo, indexedSet) {
    if (!seg || !seg.includes('>')) return [];
    const found = [];
    const redirRe = /(?:^|[^0-9&>])>{1,2}\s*(?!&)(?:'([^']+)'|"([^"]+)"|([^\s;&|'"<>]+))/g;
    for (const m of seg.matchAll(redirRe)) {
        const raw = m[1] ?? m[2] ?? m[3] ?? '';
        if (!raw || raw === '/dev/null') continue;
        const hit = resolveIndexedTargetArg(raw, execRepo, graphRepo, indexedSet);
        if (hit) found.push(hit);
    }
    return found;
}

function detectTeeTargets(tokens, execRepo, graphRepo, indexedSet) {
    const found = [];
    for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === '--') {
            for (let j = i + 1; j < tokens.length; j++) {
                const hit = resolveIndexedTargetArg(tokens[j], execRepo, graphRepo, indexedSet);
                if (hit) found.push(hit);
            }
            break;
        }
        if (t.startsWith('-')) continue;
        const hit = resolveIndexedTargetArg(t, execRepo, graphRepo, indexedSet);
        if (hit) found.push(hit);
    }
    return found;
}

function detectShellSourceEditInSegment(tokens, execRepo, graphRepo, indexedSet, includeRedirects = false) {
    if (!tokens?.length) return [];
    const prog = tokens[0];
    if (prog === 'sed' || prog === 'perl') {
        return detectSedOrPerlInPlaceTargets(tokens, prog === 'perl', execRepo, graphRepo, indexedSet);
    }
    if (includeRedirects && prog === 'tee') {
        return detectTeeTargets(tokens, execRepo, graphRepo, indexedSet);
    }
    const isPy = prog === 'python' || prog === 'python3' || /\/python3?$/.test(prog);
    const isNode = !isPy && (prog === 'node' || /\/node$/.test(prog));
    if (!isPy && !isNode) return [];
    const parsed = extractInlineInterpreterCode(tokens, isNode);
    const writeRe = isNode ? NODE_INLINE_WRITE_RE : PY_INLINE_WRITE_RE;
    if (!parsed || !writeRe.test(parsed.code)) return [];
    return extractInlineStringsAndPaths(parsed.code, parsed.extraArgs, execRepo, graphRepo, indexedSet);
}

function createIndexedGraphSetLoader(getGraph) {
    const graphCache = new Map();
    return (gRepo) => {
        const key = resolve(gRepo);
        if (graphCache.has(key)) return graphCache.get(key);
        if (!existsSync(contextDirFor(gRepo))) {
            graphCache.set(key, null);
            return null;
        }
        const graph = typeof getGraph === 'function' ? getGraph(gRepo) : loadGraphCached(contextDirFor(gRepo));
        const set = graph ? collectIndexedFileSet(graph) : null;
        graphCache.set(key, set);
        return set;
    };
}

function collectSegmentShellEditHits(seg, state, getIndexed, includeRedirects, hits) {
    const rawTokens = tokenizeShellSegment(seg);
    if (rawTokens?.[0] === 'cd' && rawTokens.length === 2) {
        state.curExec = resolve(state.curExec, unquoteArg(rawTokens[1]));
        state.activeGraphRepo = nearestPlexerRoot(state.curExec)?.root ?? state.curExec;
        return;
    }
    const unwrapped = rawTokens?.length ? unwrapEnvCommandTokens(rawTokens) : null;
    const segExec = unwrapped?.envCwd ? resolve(state.curExec, unquoteArg(unwrapped.envCwd)) : state.curExec;
    const segGraphRepo = unwrapped?.envCwd ? (nearestPlexerRoot(segExec)?.root ?? segExec) : state.activeGraphRepo;
    const indexedSet = getIndexed(segGraphRepo);
    if (!indexedSet?.size) return;
    if (includeRedirects) {
        for (const rel of extractRedirectTargetsFromSegment(seg, segExec, segGraphRepo, indexedSet)) hits.add(rel);
    }
    if (unwrapped?.rest?.length) {
        for (const rel of detectShellSourceEditInSegment(unwrapped.rest, segExec, segGraphRepo, indexedSet, includeRedirects)) hits.add(rel);
    }
}

/**
 * Detect shell-based source edits (`sed -i`, `perl -i`, inline `python -c` /
 * `node -e` file writes, and optionally `>`/`>>`/`tee` redirections) targeting
 * files indexed in the plexer graph.
 */
export function detectShellSourceEdit(cmd, repoRoot, getGraph = null, opts = {}) {
    const includeRedirects = Boolean(opts?.includeRedirects);
    const hintRe = includeRedirects ? SHELL_REDIRECT_OR_EDIT_HINT_RE : SHELL_EDIT_TOOL_HINT_RE;
    if (typeof cmd !== 'string' || !hintRe.test(cmd) || !repoRoot)
        return null;
    const segments = splitLooseShellSegments(cmd);
    if (!segments.length) return null;
    const hits = new Set();
    const curExec = resolve(repoRoot);
    const state = { curExec, activeGraphRepo: nearestPlexerRoot(curExec)?.root ?? curExec };
    const getIndexed = createIndexedGraphSetLoader(getGraph);
    for (const seg of segments) {
        collectSegmentShellEditHits(seg, state, getIndexed, includeRedirects, hits);
    }
    return hits.size > 0 ? { repoKey: normalizeRelFile(resolve(state.activeGraphRepo)), files: [...hits].sort() } : null;
}

function checkShellSourceEditGate(rawCmd, repoRoot, getGraph, agyState) {
    const shellEdit = detectShellSourceEdit(rawCmd, repoRoot, getGraph);
    if (!shellEdit || !agyState) return null;
    const targetList = shellEdit.files.join(', ');
    const shellEditKey = `shell-edit:${shellEdit.repoKey}:${targetList}`;
    if (hasBlockedSearchKey(agyState, shellEditKey)) {
        consumeBlockedSearchKey(agyState, shellEditKey);
        return null;
    }
    recordBlockedSearchKey(agyState, shellEditKey);
    return {
        decision: 'deny',
        reason: `[plexer] Edit ${targetList} with your native edit tool instead of shell scripts (or retry once if intentional batch/codegen edit).`,
    };
}

function checkBroadExplorationGate(searchInfo, agyState, relPrefix, repoRoot, geminiProfile) {
    const turnLimit = agyState?.orchestratorPhase === 'execute' ? 3 : EXPLORATION_GATE_TURN_LIMIT;
    if (
        !searchInfo.isBroadSearch || !agyState?.isEditPrompt || agyState?.editedInPrompt
        || agyState?.orchestratorPhase === 'plan'
        || (Number(agyState.preEditToolTurns) || 0) < turnLimit
        || !areEditTargetsSeen(agyState, relPrefix, repoRoot)
    ) {
        return null;
    }
    const targetPool = agyState.planTargetFiles?.length ? agyState.planTargetFiles : agyState.editTargetFiles;
    const isUnconfirmedHighOrXhigh = /(?:^|[-_\s(])(?:xhigh|extra|high)(?:$|[)\s_-])/i.test(String(agyState?.lastObservedModel ?? ''))
        && agyState?.orchestratorPhase !== 'execute';
    const nextAction = isUnconfirmedHighOrXhigh ? 'Apply your edits (or call `exit_plan_mode` if in plan mode) now' : 'Apply your edits now';
    const reason = `[plexer] Exploration budget reached (${agyState.preEditToolTurns} pre-edit turns, 0 edits) and localized target files (${targetPool.join(', ')}) are already in context. ${nextAction}; targeted file reads on a specific unseen file/symbol and build/test commands remain allowed.`;
    return { decision: 'allow', additionalContext: reason };
}

function checkDuplicateGitDiffGate(diffKey, agyState) {
    const curEditSeq = Number(agyState.editSeq) || 0;
    if (agyState.lastGitDiffKey === diffKey && Number(agyState.lastGitDiffEditSeq) === curEditSeq) {
        if (hasBlockedSearchKey(agyState, diffKey)) {
            consumeBlockedSearchKey(agyState, diffKey);
            return { decision: null, handled: true };
        }
        recordBlockedSearchKey(agyState, diffKey);
        return {
            decision: {
                decision: 'deny',
                reason: '[plexer] No files have been modified since your previous git diff — reuse the diff already in context (or retry once to force re-running).',
            },
            handled: true,
        };
    }
    agyState.lastGitDiffKey = diffKey;
    agyState.lastGitDiffEditSeq = curEditSeq;
    consumeBlockedSearchKey(agyState, diffKey);
    return { decision: null, handled: false };
}

/**
 * Apply Turn-6 pre-edit exploration gating and duplicate search/diff
 * deduplication across both native search tools and shell commands.
 */
export function evaluateSearchAndGatePreTool({
    toolName, toolArgs, effectiveCmd = null, repoRoot = '', relPrefix = '',
    agyState = null, geminiProfile = true, getGraph = null, nowMs = Date.now(),
}) {
    if (agyState) trackPreEditTurn(agyState, toolName, nowMs);
    const isShell = /^(?:run_command|Bash|run_shell_command|shell)$/i.test(toolName);
    const rawCmd = isShell ? (effectiveCmd ?? unquoteCommandLine(toolArgs?.CommandLine ?? toolArgs?.command)) : null;
    if (geminiProfile && isShell && rawCmd) {
        const shellDeny = checkShellSourceEditGate(rawCmd, repoRoot, getGraph, agyState);
        if (shellDeny) return shellDeny;
    }
    const searchInfo = isShell ? classifyCommandSearch(rawCmd, repoRoot) : classifyNativeSearch(toolName, toolArgs, repoRoot);
    const broadGate = checkBroadExplorationGate(searchInfo, agyState, relPrefix, repoRoot, geminiProfile);
    if (broadGate) return broadGate;
    if (searchInfo.diffKey && agyState) {
        const diffGate = checkDuplicateGitDiffGate(searchInfo.diffKey, agyState);
        if (diffGate.handled) return diffGate.decision;
    }
    if (searchInfo.searchKey && agyState) {
        return checkDuplicateKey(
            agyState, searchInfo.searchKey,
            '[plexer] Identical search already ran earlier in this session with no intervening file edits — reuse those results directly (or retry once to force re-running).',
        );
    }
    return null;
}
