/**
 * Multi-language export signature extraction & comment/string masking (`src/blast/oracle/exports.js`).
 */
import { extname } from 'node:path';
import { escapeRegExp } from '../../util/spans.js';

export const MAX_ORACLE_FILE_BYTES = 2 * 1024 * 1024;
export const CALLER_RELATIONS = new Set(['imports', 'calls', 'uses', 'references', 'reexports']);
export const DIRECT_CALL_RELATIONS = new Set(['calls', 'uses', 'references']);
const JS_SKIP_METHODS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'super', 'new', 'typeof', 'delete', 'void', 'await', 'yield']);
const EXT_LANG = Object.freeze({
    '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'js',
    '.ts': 'js', '.mts': 'js', '.cts': 'js', '.tsx': 'js',
    '.py': 'python', '.pyi': 'python', '.go': 'go', '.rs': 'rust',
    '.luau': 'luau', '.lua': 'luau',
});

export const langForFile = (relFile) => EXT_LANG[extname(String(relFile ?? '')).toLowerCase()] ?? 'generic';

function skipQuoted(text, i, end = text.length) {
    const q = text[i++];
    while (i < end && text[i] !== q) {
        if (text[i] === '\\' && i + 1 < end) i++;
        i++;
    }
    return i < end ? i : end - 1;
}

function forEachLine(text, fn) {
    let pos = 0;
    while (pos < text.length) {
        const nl = text.indexOf('\n', pos);
        const end = nl < 0 ? text.length : nl;
        fn(text.slice(pos, end), pos, end);
        pos = end + 1;
    }
}

function isRustLifetimeStart(text, i) {
    if (text[i] !== "'") return false;
    const prev = i > 0 ? text[i - 1] : '';
    const next = text[i + 1] ?? '';
    if (!/[A-Za-z_]/.test(next)) return false;
    if (prev === '\\' || (/[A-Za-z0-9_]/.test(prev) && prev !== 'b')) return false;
    // Character literal like `'a'` or `'\n'` has a closing `'` right after.
    if (text[i + 2] === "'") return false;
    return true;
}

function matchLuauLongBracket(text, i) {
    if (text[i] !== '[') return -1;
    let j = i + 1;
    while (j < text.length && text[j] === '=') j++;
    return text[j] === '[' ? j - i - 1 : -1;
}

function findLuauLongClose(text, startAfterOpen, level) {
    const closeTok = `]${'='.repeat(level)}]`;
    const idx = text.indexOf(closeTok, startAfterOpen);
    return idx >= 0 ? idx + closeTok.length : text.length;
}

function isJsRegexStart(text, i) {
    const prevNonWsIdx = (() => {
        let k = i - 1;
        while (k >= 0 && /\s/.test(text[k])) k--;
        return k;
    })();
    if (prevNonWsIdx < 0) return true;
    const ch = text[prevNonWsIdx];
    if ('(=[,:;!&|?{}~^+-*%<>'.includes(ch)) return true;
    if (/[A-Za-z0-9_$]/.test(ch)) {
        let start = prevNonWsIdx;
        while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1])) start--;
        const word = text.slice(start, prevNonWsIdx + 1);
        return /^(?:return|throw|case|yield|await|typeof|void|delete|new|in|instanceof|of|else|do)$/.test(word);
    }
    return false;
}

function scanJsRegexLiteral(text, i, out, blank = false) {
    const n = text.length;
    out[i] = blank ? ' ' : '/';
    i++;
    let inClass = false;
    while (i < n && text[i] !== '\n') {
        const c = text[i];
        if (c === '\\' && i + 1 < n && text[i + 1] !== '\n') {
            out[i] = blank ? ' ' : c;
            out[i + 1] = blank ? ' ' : text[i + 1];
            i += 2;
            continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
            out[i] = blank ? ' ' : '/';
            i++;
            while (i < n && /[a-z]/i.test(text[i])) { out[i] = blank ? ' ' : text[i]; i++; }
            return i;
        }
        out[i] = blank ? ' ' : c;
        i++;
    }
    return i;
}

function blankLuauComment(text, i, out) {
    const n = text.length;
    const level = matchLuauLongBracket(text, i + 2);
    const end = level >= 0
        ? findLuauLongClose(text, i + 4 + level, level)
        : (() => { const nl = text.indexOf('\n', i); return nl >= 0 ? nl + 1 : n; })();
    while (i < end) { out[i] = text[i] === '\n' ? '\n' : ' '; i++; }
    return i;
}

function blankSlashBlockComment(text, i, out) {
    const n = text.length;
    out[i++] = ' '; out[i++] = ' ';
    while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        out[i] = text[i] === '\n' ? '\n' : ' ';
        i++;
    }
    if (i < n) { out[i++] = ' '; if (i < n) out[i++] = ' '; }
    return i;
}

function isPythonRawPrefix(text, quoteIdx) {
    let k = quoteIdx - 1;
    let sawR = false;
    while (k >= 0 && /[rRbBfFuU]/.test(text[k])) {
        if (text[k] === 'r' || text[k] === 'R') sawR = true;
        k--;
    }
    return sawR && (k < 0 || !/[A-Za-z0-9_]/.test(text[k]));
}

function copyTripleQuotedPython(text, i, out, isRaw = false) {
    const n = text.length, ch = text[i], q3 = ch + ch + ch;
    out[i++] = ch; out[i++] = ch; out[i++] = ch;
    while (i < n && text.slice(i, i + 3) !== q3) {
        if (!isRaw && text[i] === '\\' && i + 1 < n) { out[i] = text[i]; out[i + 1] = text[i + 1]; i += 2; continue; }
        out[i] = text[i]; i++;
    }
    for (let k = 0; k < 3 && i < n; k++) out[i++] = ch;
    return i;
}

function copyJsTemplateLiteral(text, i, out, blank = false) {
    const n = text.length;
    out[i++] = '`';
    while (i < n) {
        const ch = text[i];
        if (ch === '\\' && i + 1 < n) {
            out[i] = blank ? ' ' : ch;
            out[i + 1] = text[i + 1] === '\n' ? '\n' : (blank ? ' ' : text[i + 1]);
            i += 2;
            continue;
        }
        if (ch === '`') { out[i++] = '`'; return i; }
        if (ch === '$' && text[i + 1] === '{') {
            out[i++] = '$';
            out[i++] = '{';
            let depth = 1;
            while (i < n && depth > 0) {
                const c = text[i];
                if (c === '`') { i = copyJsTemplateLiteral(text, i, out, blank); continue; }
                if (c === '"' || c === "'") {
                    i = blank ? maskSimpleQuoted(text, i, out, 'js') : copyQuotedLiteral(text, i, out, 'js', false);
                    continue;
                }
                if (c === '/' && text[i + 1] === '/') {
                    while (i < n && text[i] !== '\n') out[i++] = ' ';
                    continue;
                }
                if (c === '/' && text[i + 1] === '*') { i = blankSlashBlockComment(text, i, out); continue; }
                if (c === '{') depth++;
                else if (c === '}') depth--;
                out[i++] = c;
            }
            continue;
        }
        out[i++] = ch === '\n' ? '\n' : (blank ? ' ' : ch);
    }
    return i;
}

function maskSimpleQuoted(text, i, out, lang, isRaw = false) {
    const n = text.length, q = text[i];
    out[i++] = q;
    while (i < n && text[i] !== q) {
        if (!isRaw && text[i] === '\\' && i + 1 < n) {
            out[i] = ' ';
            out[i + 1] = text[i + 1] === '\n' ? '\n' : ' ';
            i += 2;
            continue;
        }
        if (text[i] === '\n') break;
        out[i++] = ' ';
    }
    if (i < n) out[i++] = q;
    return i;
}

function copyQuotedLiteral(text, i, out, lang, isRaw = false) {
    const n = text.length, q = text[i];
    out[i++] = q;
    while (i < n && text[i] !== q) {
        if (!isRaw && text[i] === '\\' && (q !== '`' || lang === 'js') && i + 1 < n) {
            out[i] = text[i]; out[i + 1] = text[i + 1]; i += 2; continue;
        }
        if (text[i] === '\n' && q !== '`') break;
        out[i] = text[i]; i++;
    }
    if (i < n) out[i] = text[i++];
    return i;
}

/** Text in which no comment, string or regex can start, in any of the languages. */
const PLAIN_RUN_RE = /[^'"`/#[-]+/y;

export function stripCommentsPreserveLines(text, lang, { blankStrings = false } = {}) {
    const n = text.length, out = new Array(n);
    const isPy = lang === 'python', isLuau = lang === 'luau', isRust = lang === 'rust', isJs = lang === 'js', isSlash = !isPy && !isLuau;
    for (let i = 0; i < n;) {
        PLAIN_RUN_RE.lastIndex = i;
        const run = PLAIN_RUN_RE.exec(text)?.[0];
        if (run) { out[i] = run; i += run.length; continue; }
        const ch = text[i], next = text[i + 1] ?? '';
        if ((isPy && ch === '#') || (isSlash && ch === '/' && next === '/')) {
            while (i < n && text[i] !== '\n') out[i++] = ' ';
            continue;
        }
        if (isLuau && ch === '-' && next === '-') { i = blankLuauComment(text, i, out); continue; }
        if (isLuau && ch === '[') {
            const level = matchLuauLongBracket(text, i);
            if (level >= 0) {
                const end = findLuauLongClose(text, i + 2 + level, level);
                while (i < end) { out[i] = text[i]; i++; }
                continue;
            }
        }
        if (isSlash && ch === '/' && next === '*') { i = blankSlashBlockComment(text, i, out); continue; }
        if (isJs && ch === '/' && next !== '/' && next !== '*' && isJsRegexStart(text, i)) {
            i = scanJsRegexLiteral(text, i, out, blankStrings);
            continue;
        }
        if (isPy && (ch === '"' || ch === "'") && next === ch && text[i + 2] === ch) {
            i = copyTripleQuotedPython(text, i, out, isPythonRawPrefix(text, i));
            continue;
        }
        if (isRust && ch === "'" && isRustLifetimeStart(text, i)) {
            out[i++] = ch;
            continue;
        }
        if (isJs && ch === '`') {
            i = copyJsTemplateLiteral(text, i, out, blankStrings);
            continue;
        }
        if (ch === '"' || ch === "'" || (ch === '`' && lang === 'go')) {
            i = (blankStrings ? maskSimpleQuoted : copyQuotedLiteral)(text, i, out, lang, isPy && isPythonRawPrefix(text, i));
            continue;
        }
        out[i] = ch; i++;
    }
    return out.join('');
}

function scanLineJsTemplate(line, start, out) {
    const n = line.length;
    let i = start, depth = 0;
    out[i++] = '`';
    while (i < n) {
        if (line[i] === '\\' && i + 1 < n) { out[i++] = ' '; out[i++] = ' '; continue; }
        if (depth === 0 && line[i] === '`') { out[i++] = '`'; return i; }
        if (line[i] === '$' && line[i + 1] === '{') { out[i++] = '$'; out[i++] = '{'; depth++; continue; }
        if (depth > 0 && line[i] === '}') { out[i++] = '}'; depth--; continue; }
        out[i++] = depth > 0 ? line[i] : ' ';
    }
    return -1;
}

function scanLineQuotedLiteral(line, start, out, q, isRaw) {
    const n = line.length;
    let i = start;
    out[i++] = q;
    while (i < n) {
        if (!isRaw && line[i] === '\\' && i + 1 < n) { out[i++] = ' '; out[i++] = ' '; continue; }
        if (line[i] === q) { out[i++] = q; return i; }
        out[i++] = ' ';
    }
    return -1;
}

export function maskLineStringsAndComments(line, lang) {
    const n = line.length, out = new Array(n);
    const isPy = lang === 'python', isLuau = lang === 'luau', isRust = lang === 'rust', isJs = lang === 'js', isSlash = !isPy && !isLuau;
    for (let i = 0; i < n;) {
        const ch = line[i], next = line[i + 1] ?? '';
        if ((isPy && ch === '#') || (isLuau && ch === '-' && next === '-') || (isSlash && ch === '/' && next === '/')) {
            while (i < n) out[i++] = ' ';
            break;
        }
        if (isSlash && ch === '/' && next === '*') {
            out[i++] = ' '; out[i++] = ' ';
            while (i < n && !(line[i] === '*' && line[i + 1] === '/')) out[i++] = ' ';
            if (i < n) { out[i++] = ' '; if (i < n) out[i++] = ' '; }
            continue;
        }
        if (isJs && ch === '/' && next !== '/' && next !== '*' && isJsRegexStart(line, i)) {
            i = scanJsRegexLiteral(line, i, out, true);
            continue;
        }
        if (isRust && ch === "'" && isRustLifetimeStart(line, i)) { out[i++] = ch; continue; }
        if (isJs && ch === '`') {
            i = scanLineJsTemplate(line, i, out);
            if (i < 0) return null;
            continue;
        }
        if (ch === '"' || ch === "'" || (ch === '`' && lang === 'go')) {
            i = scanLineQuotedLiteral(line, i, out, ch, isPy && isPythonRawPrefix(line, i));
            if (i < 0) return null;
            continue;
        }
        out[i++] = ch;
    }
    return out.join('');
}

export function findBalancedClose(text, openIdx, openCh = '(', closeCh = ')', lang = 'js') {
    if (openIdx < 0 || text[openIdx] !== openCh) return -1;
    let depth = 0;
    const isPy = lang === 'python', isLuau = lang === 'luau', isRust = lang === 'rust', isSlash = !isPy && !isLuau;
    for (let i = openIdx; i < text.length; i++) {
        const ch = text[i], next = text[i + 1] ?? '';
        if (isPy && ch === '#') { const nl = text.indexOf('\n', i); if (nl < 0) break; i = nl; continue; }
        if (isSlash && ch === '/' && next === '/') { const nl = text.indexOf('\n', i); if (nl < 0) break; i = nl; continue; }
        if (isSlash && ch === '/' && next === '*') { const end = text.indexOf('*/', i + 2); if (end < 0) break; i = end + 1; continue; }
        if (isLuau && ch === '-' && next === '-') {
            const lvl = matchLuauLongBracket(text, i + 2);
            i = lvl >= 0 ? findLuauLongClose(text, i + 4 + lvl, lvl) - 1 : (text.indexOf('\n', i) < 0 ? text.length : text.indexOf('\n', i));
            continue;
        }
        if (isRust && ch === "'" && isRustLifetimeStart(text, i)) continue;
        if (ch === '"' || ch === "'" || ch === '`') { i = skipQuoted(text, i); continue; }
        if (ch === openCh) depth++;
        else if (ch === closeCh && --depth === 0) return i;
    }
    return -1;
}

function skipOptionalGenerics(text, idx) {
    let i = idx;
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] === '<') {
        const close = findBalancedClose(text, i, '<', '>');
        if (close > i) { i = close + 1; while (i < text.length && /\s/.test(text[i])) i++; }
    }
    return i;
}

function scanTopLevel(str, startIdx, onTopChar, { trackAngles = false } = {}) {
    let paren = 0, bracket = 0, brace = 0, angle = 0, inDefault = false;
    for (let i = startIdx; i < str.length; i++) {
        const ch = str[i], prev = i > 0 ? str[i - 1] : '', next = str[i + 1] ?? '';
        if (ch === '"' || ch === "'" || ch === '`') { i = skipQuoted(str, i); continue; }
        if (ch === '(') paren++;
        else if (ch === ')' && paren > 0) paren--;
        else if (ch === '[') bracket++;
        else if (ch === ']' && bracket > 0) bracket--;
        else if (ch === '{') brace++;
        else if (ch === '}' && brace > 0) brace--;
        else if (trackAngles && ch === '<' && next !== '=' && next !== '<' && (!inDefault || /[A-Za-z0-9_$]/.test(prev)) && (prev !== ' ' || next !== ' ')) angle++;
        else if (trackAngles && ch === '>' && angle > 0 && prev !== '=' && prev !== '-') angle--;
        else if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
            if (ch === '=' && next !== '>' && next !== '=' && !/[!<>=]/.test(prev)) inDefault = true;
            else if (ch === ',') inDefault = false;
            const stop = onTopChar(ch, i, prev, next);
            if (stop !== undefined) return stop;
        }
    }
    return -1;
}

export function splitTopLevel(str, opts = {}) {
    const trimmed = String(str ?? '').trim();
    if (!trimmed) return [];
    const parts = [];
    let start = 0;
    scanTopLevel(trimmed, 0, (ch, i) => {
        if (ch === ',') {
            const seg = trimmed.slice(start, i).trim();
            if (seg) parts.push(seg);
            start = i + 1;
        }
    }, opts);
    const tail = trimmed.slice(start).trim();
    if (tail) parts.push(tail);
    return parts;
}

const findTopLevelChar = (str, targetCh, startIdx = 0) => scanTopLevel(str, startIdx, (ch, i, prev, next) => {
    if (ch !== targetCh) return undefined;
    if (targetCh === '=' && (next === '>' || next === '=' || /[!<>=]/.test(prev))) return undefined;
    return i;
}, { trackAngles: true });

const skipTypeToEquals = (text, startIdx) => scanTopLevel(text, startIdx, (ch, i, prev, next) => {
    if (ch === ';') return -1;
    if (ch === '=' && next !== '>' && next !== '=' && !/[!<>=]/.test(prev)) return i;
}, { trackAngles: true });

function classifyParamByLang(raw, lang, idx, isMethod) {
    if (lang === 'js') {
        const p = raw.replace(/^(?:(?:public|private|protected|readonly|override)\s+)+/, '').trim();
        if (idx === 0 && /^this(?:\s*:|$)/.test(p)) return 'skip';
        if (p.startsWith('...')) return 'rest';
        const eqIdx = findTopLevelChar(p, '='), colIdx = findTopLevelChar(p, ':');
        const lhs = (colIdx >= 0 && (eqIdx < 0 || colIdx < eqIdx) ? p.slice(0, colIdx) : (eqIdx >= 0 ? p.slice(0, eqIdx) : p)).trim();
        return (eqIdx >= 0 || lhs.endsWith('?')) ? 'optional' : 'required';
    }
    if (lang === 'python') {
        if (raw === '/' || raw === '*' || (isMethod && idx === 0 && /^(?:self|cls)(?:\s*:|$)/.test(raw))) return 'skip';
        if (raw.startsWith('*')) return 'rest';
        return findTopLevelChar(raw, '=') >= 0 ? 'optional' : 'required';
    }
    if (lang === 'go') return /(?:^|\s)\.\.\./.test(raw) ? 'rest' : 'required';
    if (lang === 'rust') {
        if (isMethod && idx === 0 && /^(?:&\s*(?:mut\s+)?)?(?:mut\s+)?self(?:\s*:|$)/.test(raw)) return 'skip';
        return raw === '...' ? 'rest' : 'required';
    }
    if (lang === 'luau') {
        if (raw === '...' || raw.startsWith('...')) return 'rest';
        const colIdx = findTopLevelChar(raw, ':');
        const lhs = (colIdx >= 0 ? raw.slice(0, colIdx) : raw).trim(), rhs = colIdx >= 0 ? raw.slice(colIdx + 1).trim() : '';
        return (lhs.endsWith('?') || rhs.endsWith('?') || findTopLevelChar(raw, '=') >= 0) ? 'optional' : 'required';
    }
    if (raw.startsWith('...') || raw.startsWith('*')) return 'rest';
    return (findTopLevelChar(raw, '=') >= 0 || raw.endsWith('?')) ? 'optional' : 'required';
}

const EMPTY_SENTINEL_DEFAULT_RE = /^(?:\{\s*\}|\[\s*\]|undefined|null|None|false|False|''|"")$/;

function extractLeadingBodyPreview(text, closeParenIdx, lang) {
    if (!text || closeParenIdx < 0) return '';
    const after = text.slice(closeParenIdx + 1, closeParenIdx + 1400);
    if (lang === 'js') {
        const braceIdx = after.indexOf('{');
        if (braceIdx < 0 || braceIdx > 220) return '';
        const body = after.slice(braceIdx + 1);
        const lines = [];
        for (const line of body.split(/\r?\n/)) {
            const t = line.trim();
            if (!t) continue;
            if (/^(?:(?:async\s+)?function\b|class\b)/.test(t) && lines.length > 0) break;
            lines.push(t);
            if (lines.length >= 14) break;
        }
        return lines.join('\n');
    }
    if (lang === 'python') {
        const colIdx = after.indexOf(':');
        if (colIdx < 0 || colIdx > 220) return '';
        const body = after.slice(colIdx + 1);
        const lines = [];
        for (const line of body.split(/\r?\n/)) {
            const t = line.trim();
            if (!t || /^["']{3}/.test(t)) continue;
            if (/^(?:async\s+)?def\b|^class\b/.test(t) && lines.length > 0) break;
            lines.push(t);
            if (lines.length >= 14) break;
        }
        return lines.join('\n');
    }
    return '';
}

function extractGuardedDefaultNames(rawParam, lang) {
    if (lang !== 'js' && lang !== 'python') return null;
    const p = lang === 'js'
        ? rawParam.replace(/^(?:(?:public|private|protected|readonly|override)\s+)+/, '').trim()
        : rawParam.trim();
    const eqIdx = findTopLevelChar(p, '=');
    const colIdx = findTopLevelChar(p, ':');
    const lhs = (colIdx >= 0 && (eqIdx < 0 || colIdx < eqIdx) ? p.slice(0, colIdx) : (eqIdx >= 0 ? p.slice(0, eqIdx) : p)).trim();
    if (eqIdx >= 0) {
        const defVal = p.slice(eqIdx + 1).trim();
        if (!EMPTY_SENTINEL_DEFAULT_RE.test(defVal)) return null;
    } else if (!(lang === 'js' && lhs.endsWith('?'))) {
        return null;
    }
    const cleanLhs = lhs.replace(/\?$/, '').trim();
    if (/^[A-Za-z_$]\w*$/.test(cleanLhs)) return [cleanLhs];
    if (lang === 'js' && cleanLhs.startsWith('{') && cleanLhs.endsWith('}')) {
        const names = [];
        for (const seg of splitTopLevel(cleanLhs.slice(1, -1))) {
            if (findTopLevelChar(seg, '=') >= 0 || seg.trim().startsWith('...')) continue;
            const m = /^(?:[A-Za-z_$]\w*\s*:\s*)?([A-Za-z_$]\w*)$/.exec(seg.trim());
            if (m) names.push(m[1]);
        }
        return names.length ? names : null;
    }
    return null;
}

function isDefaultParamRuntimeGuarded(rawParam, lang, bodyPreview) {
    if (!bodyPreview) return false;
    const names = extractGuardedDefaultNames(rawParam, lang);
    if (!names?.length) return false;
    const lines = bodyPreview.split('\n');
    const throwRe = lang === 'python' ? /\braise\b/ : /\bthrow\b/;
    for (let i = 0; i < lines.length; i++) {
        if (!/^if\b/.test(lines[i])) continue;
        const windowText = lines.slice(i, Math.min(lines.length, i + 3)).join(' ');
        if (!throwRe.test(windowText)) continue;
        const cond = lines[i];
        for (const name of names) {
            const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const guardRe = lang === 'python'
                ? new RegExp(`(?:\\bnot\\s+${esc}\\b|\\b${esc}\\s+is\\s+None\\b|\\b${esc}\\s*==\\s*(?:None|['"]\\s*['"])|\\bnot\\s+${esc}\\.(?:get\\(|[A-Za-z_]\\w*))`)
                : new RegExp(`(?:!\\s*${esc}\\b|!\\s*${esc}\\s*(?:\\?\\.|\\.)[A-Za-z_$]\\w*|\\b${esc}\\s*(?:===?|==)\\s*(?:null|undefined|['"]\\s*['"])|\\btypeof\\s+${esc}(?:\\s*(?:\\?\\.|\\.)[A-Za-z_$]\\w*)?\\s*!==?)`);
            if (guardRe.test(cond)) return true;
        }
    }
    return false;
}

function extractPythonKwOnlyKeys(params) {
    const keys = [];
    let sawStar = false;
    for (const raw of params) {
        const p = raw.trim();
        if (!p) continue;
        if (p === '*' || (p.startsWith('*') && !p.startsWith('**'))) { sawStar = true; continue; }
        if (p.startsWith('**')) break;
        if (sawStar && findTopLevelChar(p, '=') < 0) {
            const name = p.split(':')[0].trim();
            if (/^[A-Za-z_]\w*$/.test(name)) keys.push(name);
        }
    }
    return [...new Set(keys)].sort();
}

function collectSingleBranchThrowGuards(bodyPreview) {
    const lines = bodyPreview.split('\n');
    const conds = [];
    for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        if (!/^if\b/.test(ln)) continue;
        // Skip disjunctive conditions like `if (!opts.a && !opts.b) throw` where either key alone satisfies the guard.
        if (ln.includes('&&')) continue;
        const sameLineThrow = /\bthrow\b/.test(ln);
        const blockThrow = ln.includes('{') && !/\breturn\b/.test(ln) && /\bthrow\b/.test(lines[i + 1] ?? '');
        if (sameLineThrow || blockThrow) conds.push(ln);
    }
    return conds.join('\n');
}

const OPTIONS_PARAM_NAME_RE = /^(?:opts?|options?|cfg|config|params?|ctx|context|settings?|args?)$/i;

function extractJsGuardedKeysForParam(raw, guardText, keys) {
    const p = raw.replace(/^(?:(?:public|private|protected|readonly|override)\s+)+/, '').trim();
    const eqIdx = findTopLevelChar(p, '=');
    const colIdx = findTopLevelChar(p, ':');
    const lhs = (colIdx >= 0 && (eqIdx < 0 || colIdx < eqIdx) ? p.slice(0, colIdx) : (eqIdx >= 0 ? p.slice(0, eqIdx) : p)).replace(/\?$/, '').trim();
    if (lhs.startsWith('{') && lhs.endsWith('}')) {
        for (const seg of splitTopLevel(lhs.slice(1, -1))) {
            if (findTopLevelChar(seg, '=') >= 0 || seg.trim().startsWith('...')) continue;
            const m = /^([A-Za-z_$]\w*)(?:\s*:\s*([A-Za-z_$]\w*))?$/.exec(seg.trim());
            if (!m) continue;
            const esc = (m[2] || m[1]).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            if (new RegExp(`(?:!\\s*${esc}\\b|\\b${esc}\\s*(?:===?|==)\\s*(?:null|undefined|['"]\\s*['"])|\\btypeof\\s+${esc}\\s*!==?)`).test(guardText)) {
                keys.add(m[1]);
            }
        }
        return;
    }
    if (!OPTIONS_PARAM_NAME_RE.test(lhs)) return;
    const esc = lhs.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const propRe = new RegExp(`(?:!\\s*${esc}\\s*(?:\\?\\.|\\.)([A-Za-z_$]\\w*)|\\b${esc}\\s*(?:\\?\\.|\\.)([A-Za-z_$]\\w*)\\s*(?:===?|==)\\s*(?:null|undefined|['"]\\s*['"])|\\btypeof\\s+${esc}\\s*(?:\\?\\.|\\.)([A-Za-z_$]\\w*)\\s*!==?)`, 'g');
    let pm;
    while ((pm = propRe.exec(guardText)) !== null) {
        const k = pm[1] || pm[2] || pm[3];
        if (k) keys.add(k);
    }
}

function extractRequiredObjectKeys(params, lang, bodyPreview) {
    if (lang === 'python') return extractPythonKwOnlyKeys(params);
    if (lang !== 'js' || !bodyPreview) return [];
    const guardText = collectSingleBranchThrowGuards(bodyPreview);
    if (!guardText) return [];
    const keys = new Set();
    for (const raw of params) extractJsGuardedKeysForParam(raw, guardText, keys);
    return keys.size ? [...keys].sort() : [];
}

function analyzeParams(rawParams, lang, { isMethod = false, bodyPreview = '' } = {}) {
    const params = splitTopLevel(rawParams, { trackAngles: lang === 'js' || lang === 'rust' || lang === 'luau' });
    let minRequiredArgs = 0, sawOptOrRest = false, hasRest = false, fixedCount = 0;

    for (let idx = 0; idx < params.length; idx++) {
        const p = params[idx].trim();
        if (!p) continue;
        let kind = classifyParamByLang(p, lang, idx, isMethod);
        if (kind === 'skip') continue;
        if (kind === 'rest') { hasRest = sawOptOrRest = true; continue; }
        fixedCount++;
        if (kind === 'optional' && !sawOptOrRest && isDefaultParamRuntimeGuarded(p, lang, bodyPreview)) {
            kind = 'required';
        }
        if (kind === 'optional') { sawOptOrRest = true; continue; }
        if (!sawOptOrRest) minRequiredArgs++;
    }
    const requiredObjectKeys = extractRequiredObjectKeys(params, lang, bodyPreview);
    return {
        callable: true, minRequiredArgs, hasRest, maxArgs: hasRest ? Infinity : fixedCount,
        ...(requiredObjectKeys.length ? { requiredObjectKeys } : {}),
    };
}

/** The body after a parameter list: a block, or the expression of an arrow function. */
function jsBodyAfter(text, close) {
    const start = /^[^{;]{0,220}?(?:=>\s*(?!\{|\s)|(?=\{))/.exec(text.slice(close + 1, close + 400));
    if (!start) return '';
    const at = close + 1 + start[0].length;
    if (text[at] === '{') return text.slice(at, findBalancedClose(text, at, '{', '}') + 1);
    return /^[^;\n]*/.exec(text.slice(at))[0];
}

/** Where a function declared in this text has its parameter list. */
function findLocalParams(text, name) {
    const decl = new RegExp(`^[ \\t]*(?:export\\s+)?(?:(?:async\\s+)?function\\s*\\*?\\s*${name}\\s*|(?:const|let|var)\\s+${name}\\s*=\\s*(?:async\\s*)?)(?=\\()`, 'm').exec(text);
    if (!decl) return null;
    const open = decl.index + decl[0].length;
    return { open, close: findBalancedClose(text, open) };
}

/**
 * Whether a call without this parameter still works. JavaScript passes undefined, which is harmless
 * where the value is only handed on, compared, or checked first. An unused parameter is not finished yet.
 */
function toleratesMissing(text, close, name, seen = new Set()) {
    const body = jsBodyAfter(text, close), id = `(?<![\\w$.])${escapeRegExp(name)}(?![\\w$])`;
    if (!new RegExp(id).test(body) || new RegExp(`!\\s*${id}[^\\n]*\\)\\s*\\{?\\s*throw\\b`).test(body)) return false;
    if (new RegExp(`(?:\\bif\\s*\\(|!)\\s*${id}|${id}\\s*(?:\\?\\?|\\|\\||&&|\\?(?!\\.))`).test(body)) return true;
    if (new RegExp(`${id}\\s*(?:\\.(?!\\.)|[\\[(*/%+-])|(?:[*/%+-]|\\$\\{|\\.\\.\\.|\\bof\\b|\\bin\\b)\\s*${id}`).test(body)) return false;
    // Handed on: a local function decides whether it needs the value.
    for (const call of body.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?=\()/g)) {
        const open = call.index + call[0].length, callee = seen.has(call[1]) ? null : findLocalParams(text, escapeRegExp(call[1]));
        if (!callee) continue;
        const at = splitTopLevel(body.slice(open + 1, findBalancedClose(body, open))).findIndex((arg) => arg.trim() === name);
        const param = at < 0 ? null : splitTopLevel(text.slice(callee.open + 1, callee.close))[at]?.trim();
        if (param && /^[\w$]+$/.test(param) && !toleratesMissing(text, callee.close, param, new Set([...seen, call[1]]))) return false;
    }
    return true;
}

function analyzeJsParams(text, open, close, opts = {}) {
    const rawParams = text.slice(open + 1, close);
    const info = analyzeParams(rawParams, 'js', { ...opts, bodyPreview: extractLeadingBodyPreview(text, close, 'js') });
    const countNeeded = () => {
        const params = splitTopLevel(rawParams).map((param) => param.trim());
        let needed = info.minRequiredArgs;
        // A type annotation or a destructured parameter is a requirement of its own.
        while (/^[\w$]+$/.test(params[needed - 1] ?? '') && toleratesMissing(text, close, params[needed - 1])) needed--;
        return needed;
    };
    return { ...info, countNeeded };
}

/** The export with only the arguments its callers cannot leave out. Reads function bodies, so it runs only when the count grew. */
export function withNeededArgs(info, beforeMinArgs) {
    return info?.countNeeded && info.minRequiredArgs > beforeMinArgs ? { ...info, minRequiredArgs: info.countNeeded() } : info;
}

function recordExport(map, info) {
    const prev = map.get(info.name);
    if (!prev || (!prev.callable && info.callable)) { map.set(info.name, info); return; }
    if (prev.callable && info.callable) {
        prev.minRequiredArgs = Math.min(prev.minRequiredArgs, info.minRequiredArgs);
        prev.hasRest = prev.hasRest || info.hasRest;
        prev.maxArgs = Math.max(prev.maxArgs, info.maxArgs);
        if (prev.requiredObjectKeys && info.requiredObjectKeys) {
            const right = new Set(info.requiredObjectKeys);
            const shared = prev.requiredObjectKeys.filter((k) => right.has(k));
            if (shared.length) prev.requiredObjectKeys = shared;
            else delete prev.requiredObjectKeys;
        } else {
            delete prev.requiredObjectKeys;
        }
    }
}

function parseJsCallableRhs(text, eqIdx) {
    let i = eqIdx + 1;
    while (i < text.length && /\s/.test(text[i])) i++;
    const rest = text.slice(i);
    const fnM = /^(?:async\s+)?function\s*\*?\s*(?:[A-Za-z_$]\w*)?/.exec(rest);
    if (fnM) {
        const open = skipOptionalGenerics(text, i + fnM[0].length), close = findBalancedClose(text, open);
        if (close > open) return analyzeJsParams(text, open, close);
    }
    const asyncM = /^(?:async\s+)?/.exec(rest);
    const arrowOpen = skipOptionalGenerics(text, i + (asyncM ? asyncM[0].length : 0));
    if (text[arrowOpen] === '(') {
        const close = findBalancedClose(text, arrowOpen);
        if (close > arrowOpen && /^\s*(?::[\s\S]{0,120}?)?=>/.test(text.slice(close + 1, close + 160))) {
            return analyzeJsParams(text, arrowOpen, close);
        }
    }
    if (/^(?:async\s+)?[A-Za-z_$]\w*\s*=>/.test(rest)) return { callable: true, minRequiredArgs: 1, hasRest: false, maxArgs: 1 };
    const idM = /^([A-Za-z_$]\w*)\s*(?:;|\r?\n|$)/.exec(rest);
    return idM ? { aliasOf: idM[1] } : null;
}

function extractJsClassMembers(body, className, exportsMap) {
    let ctorSig = null, depth = 0;
    for (let i = 0; i < body.length; i++) {
        const ch = body[i];
        if (ch === '"' || ch === "'" || ch === '`') { i = skipQuoted(body, i); continue; }
        if (ch === '{') { depth++; continue; }
        if (ch === '}') { depth = Math.max(0, depth - 1); continue; }
        if (depth !== 0 || (i > 0 && body[i - 1] !== '\n' && body[i - 1] !== ';')) continue;
        const m = /^[ \t]*(?:(public|private|protected)\s+)?(?:(?:static|async|override|readonly)\s+)*(?:(get|set)\s+)?\*?\s*(#?[A-Za-z_$]\w*)/.exec(body.slice(i));
        if (!m) continue;
        const open = skipOptionalGenerics(body, i + m[0].length), close = findBalancedClose(body, open);
        if (close <= open || !/^\s*(?::[^{;\n]*)?\{/.test(body.slice(close + 1, close + 120))) continue;
        const sig = analyzeJsParams(body, open, close, { isMethod: true });
        if (m[3] === 'constructor') ctorSig = sig;
        else if (m[1] !== 'private' && m[1] !== 'protected' && !m[2] && !m[3].startsWith('#') && !JS_SKIP_METHODS.has(m[3])) {
            recordExport(exportsMap, { name: `${className}.${m[3]}`, bareName: m[3], kind: 'method', isMethod: true, ...sig });
        }
        i = close;
    }
    return ctorSig;
}

/** Records every name a `const a = 1, { b, c: d } = x` statement declares. */
function recordDeclaredNames(stripped, from, exportsMap) {
    const end = scanTopLevel(stripped, from, (ch, i, prev, next) => (ch === ';' || (ch === '\n' && /\S/.test(next)) ? i : undefined));
    for (const part of splitTopLevel(stripped.slice(from, end < 0 ? undefined : end))) {
        const eq = findTopLevelChar(part, '='), left = eq < 0 ? part : part.slice(0, eq);
        const names = /^[{[]/.test(left) ? left.matchAll(/([A-Za-z_$][\w$]*)\s*(?=[,}\]=])/g) : [/^([A-Za-z_$][\w$]*)/.exec(left)];
        for (const m of names) if (m) recordExport(exportsMap, { name: m[1], kind: 'const', callable: false });
    }
}

/** Records the keys of an object that is exported whole. */
function recordObjectExports(stripped, open, { exportsMap, exportLists }) {
    const close = findBalancedClose(stripped, open, '{', '}');
    for (const part of close > open ? splitTopLevel(stripped.slice(open + 1, close)) : []) {
        const [, name, value] = /^(?:(?:async|get)\s+|\*\s*)*["']?([A-Za-z_$][\w$]*)["']?\s*(?:$|\(|:\s*([\s\S]*))/.exec(part) ?? [];
        if (!name) recordUnknownNames(exportsMap, part);
        else if (value === undefined && !part.endsWith(name)) recordExport(exportsMap, { name, kind: 'function', callable: false, onDefault: true });
        else if (/^[\w$]+$/.test(value ?? name)) exportLists.push({ localName: value ?? name, expName: name, onDefault: true });
        else recordExport(exportsMap, { name, kind: 'const', callable: false, onDefault: true });
    }
}

function parseJsTopLevelDecl(line, pos, { stripped, exportsMap, locals, aliases }) {
    const fnM = /^[ \t]*(export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$]\w*)/.exec(line);
    if (fnM) {
        const open = skipOptionalGenerics(stripped, pos + fnM[0].length), close = findBalancedClose(stripped, open);
        if (close > open) {
            const info = { name: fnM[2], kind: 'function', ...analyzeJsParams(stripped, open, close) };
            locals.set(fnM[2], info);
            if (fnM[1]) {
                recordExport(exportsMap, info);
                if (/\bdefault\b/.test(fnM[1])) recordExport(exportsMap, { ...info, name: 'default' });
            }
            return true;
        }
    }
    const typeM = /^[ \t]*export\s+(?:declare\s+)?(interface|type|(?:const\s+)?enum|namespace)\s+([A-Za-z_$]\w*)\b/.exec(line);
    if (typeM) {
        recordExport(exportsMap, { name: typeM[2], kind: typeM[1], callable: false });
        return true;
    }
    const exportedVar = /^[ \t]*export\s+(?:declare\s+)?(?:const|let|var)\s+/.exec(line);
    if (exportedVar) recordDeclaredNames(stripped, pos + exportedVar[0].length, exportsMap);
    const varM = /^[ \t]*(export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$]\w*)\b/.exec(line);
    if (varM) {
        const isExp = Boolean(varM[1]), name = varM[2], eqIdx = skipTypeToEquals(stripped, pos + varM[0].length);
        let info = { name, kind: 'const', callable: false };
        if (eqIdx >= 0) {
            const rhs = parseJsCallableRhs(stripped, eqIdx);
            if (rhs?.callable) info = { name, kind: 'function', ...rhs };
            else if (rhs?.aliasOf) aliases.push({ isExp, name, target: rhs.aliasOf });
        }
        locals.set(name, info);
        if (isExp) recordExport(exportsMap, info);
        return true;
    }
    const clsM = /^[ \t]*(export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$]\w*)\b/.exec(line);
    if (clsM) {
        const isExp = Boolean(clsM[1]), name = clsM[2], brace = stripped.indexOf('{', pos + clsM[0].length);
        const close = brace >= 0 && brace < pos + 1200 ? findBalancedClose(stripped, brace, '{', '}') : -1;
        const ctor = isExp && close > brace ? extractJsClassMembers(stripped.slice(brace + 1, close), name, exportsMap) : null;
        const info = ctor ? { name, kind: 'class', ...ctor } : { name, kind: 'class', callable: false };
        locals.set(name, info);
        if (isExp) {
            recordExport(exportsMap, info);
            if (/\bdefault\b/.test(clsM[1])) recordExport(exportsMap, { ...info, name: 'default' });
        }
        return true;
    }
    return false;
}

function parseJsExportForm(line, pos, state) {
    const { stripped, exportsMap, aliases, exportLists } = state;
    if (/^[ \t]*export\s+(?:type\s+)?\{/.test(line)) {
        const open = stripped.indexOf('{', pos), close = findBalancedClose(stripped, open, '{', '}');
        if (close > open) {
            const isRe = /^\s*from\s+['"]/.test(stripped.slice(close + 1, close + 120));
            for (const raw of stripped.slice(open + 1, close).split(',')) {
                const asM = /^([A-Za-z_$]\w*)(?:\s+as\s+([A-Za-z_$]\w*))?$/.exec(raw.trim().replace(/^type\s+/, ''));
                if (!asM) continue;
                if (isRe) recordExport(exportsMap, { name: asM[2] || asM[1], kind: 'reexport', callable: false });
                else exportLists.push({ localName: asM[1], expName: asM[2] || asM[1] });
            }
        }
        return;
    }
    const starAs = /^[ \t]*export\s*\*\s*as\s+([\w$]+)/.exec(line);
    if (starAs) {
        recordExport(exportsMap, { name: starAs[1], kind: 'reexport', callable: false });
        return;
    }
    const cjsProp = /^[ \t]*(?:module\.)?exports\.([A-Za-z_$]\w*)\s*=/.exec(line);
    if (cjsProp) {
        const rhs = parseJsCallableRhs(stripped, pos + cjsProp[0].length - 1);
        if (rhs?.callable) recordExport(exportsMap, { name: cjsProp[1], kind: 'function', onDefault: true, ...rhs });
        else if (rhs?.aliasOf) aliases.push({ isExp: true, name: cjsProp[1], target: rhs.aliasOf, onDefault: true });
        else recordExport(exportsMap, { name: cjsProp[1], kind: 'const', callable: false, onDefault: true });
        return;
    }
    const defM = /^[ \t]*export\s+default\s+/.exec(line);
    if (defM) {
        const rhsStart = pos + defM[0].length;
        const tail = stripped.slice(rhsStart);
        if (tail.startsWith('{')) {
            recordExport(exportsMap, { name: 'default', kind: 'object', callable: false });
            recordObjectExports(stripped, rhsStart, state);
            return;
        }
        const rhs = parseJsCallableRhs(stripped, rhsStart - 1);
        if (rhs?.callable) recordExport(exportsMap, { name: 'default', kind: 'function', ...rhs });
        else if (rhs?.aliasOf) aliases.push({ isExp: true, name: 'default', target: rhs.aliasOf });
        else recordExport(exportsMap, { name: 'default', kind: 'export', callable: false });
        return;
    }
    if (/^[ \t]*module\.exports\s*=\s*\{/.test(line)) {
        recordObjectExports(stripped, stripped.indexOf('{', pos), state);
        return;
    }
    const cjsDef = /^[ \t]*module\.exports\s*=/.exec(line);
    if (cjsDef) {
        const eqPos = pos + cjsDef[0].length - 1;
        const rhs = parseJsCallableRhs(stripped, eqPos);
        const namedFn = /^\s*(?:async\s+)?function\s*\*?\s*([A-Za-z_$]\w*)/.exec(stripped.slice(eqPos + 1));
        if (rhs?.callable) {
            recordExport(exportsMap, { name: 'default', kind: 'function', ...rhs });
            if (namedFn) recordExport(exportsMap, { name: namedFn[1], kind: 'function', ...rhs });
        } else if (rhs?.aliasOf) {
            aliases.push({ isExp: true, name: 'default', target: rhs.aliasOf, isWholeModule: true });
        } else recordUnknownNames(exportsMap, line);
    }
}

function advanceBraceDepth(stripped, pos, end, depth) {
    let nextDepth = depth;
    for (let k = pos; k < end; k++) {
        const ch = stripped[k];
        if (ch === '"' || ch === "'" || ch === '`') { k = skipQuoted(stripped, k, end); continue; }
        if (ch === '{') nextDepth++;
        else if (ch === '}' && nextDepth > 0) nextDepth--;
    }
    return nextDepth;
}

/** Records `*` for exports that cannot be listed, such as those of `module.exports = build()`, with the code that makes them. */
function recordUnknownNames(map, source) {
    map.set('*', { name: '*', kind: 'export', callable: false, source: `${map.get('*')?.source ?? ''}${source.trim()}\n` });
}
/** Exports that do not start a line, or whose names are computed. The line parser does not see them. */
const UNREAD_EXPORT_RE = /(?<!^)\bexport\s*\{|\bexport\s*=(?!=)|(?<!^|[\w$.])(?:module\.)?exports\s*(?:\.\s*[\w$]+\s*)?=(?!=)|(?<![\w$.])(?:module\.)?exports\s*[[,)]/m;

function extractJsExports(text) {
    const stripped = stripCommentsPreserveLines(text, 'js');
    const exportsMap = new Map(), locals = new Map(), aliases = [], exportLists = [];
    const state = { stripped, exportsMap, locals, aliases, exportLists };
    let depth = 0;

    forEachLine(stripped, (line, pos, end) => {
        // Braces inside a regex can throw the count off. An unindented export is at the top level.
        if (/^(?:export|module\.exports)\b/.test(line)) depth = 0;
        if (depth === 0 && !parseJsTopLevelDecl(line, pos, state)) {
            parseJsExportForm(line, pos, state);
        }
        depth = advanceBraceDepth(stripped, pos, end, depth);
    });

    if (UNREAD_EXPORT_RE.test(stripped) && UNREAD_EXPORT_RE.test(stripCommentsPreserveLines(text, 'js', { blankStrings: true }))) recordUnknownNames(exportsMap, stripped);
    for (const a of aliases) {
        const tgt = locals.get(a.target), extra = a.onDefault ? { onDefault: true } : {};
        if (tgt?.callable) { const info = { ...tgt, ...extra, name: a.name }; locals.set(a.name, info); if (a.isExp) recordExport(exportsMap, info); }
        else if (a.isWholeModule) recordUnknownNames(exportsMap, a.target);
        else if (a.isExp) recordExport(exportsMap, { name: a.name, kind: 'export', callable: false, ...extra });
    }
    for (const { localName, expName, onDefault } of exportLists) {
        const tgt = locals.get(localName) ?? { kind: 'export', callable: false };
        recordExport(exportsMap, { ...tgt, name: expName, ...(onDefault ? { onDefault } : {}) });
    }
    return exportsMap;
}

function extractSimpleLangExports(text, lang) {
    const stripped = stripCommentsPreserveLines(text, lang);
    const exportsMap = new Map(), locals = new Map(), tableFns = new Map();
    let pyAll = null;
    if (lang === 'python') {
        const allM = /^__all__\s*=\s*[\[(]([\s\S]*?)[\])]/m.exec(stripped);
        if (allM) pyAll = new Set([...allM[1].matchAll(/['"]([A-Za-z_]\w*)['"]/g)].map((m) => m[1]));
    }
    forEachLine(stripped, (line, pos) => {
        if (lang === 'python') {
            const m = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
            if (m) {
                const open = pos + m[0].length - 1, close = findBalancedClose(stripped, open);
                if (close > open) locals.set(m[1], { name: m[1], kind: 'function', ...analyzeParams(stripped.slice(open + 1, close), 'python', { bodyPreview: extractLeadingBodyPreview(stripped, close, 'python') }) });
                return;
            }
            const cm = /^class\s+([A-Za-z_]\w*)\b/.exec(line) || /^([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=/.exec(line);
            if (cm) locals.set(cm[1], { name: cm[1], kind: line.startsWith('class') ? 'class' : 'const', callable: false });
        } else if (lang === 'go') {
            const m = /^func\s+([A-Z]\w*)(?:\[[^\]]*\])?\s*\(/.exec(line);
            if (m) {
                const open = pos + m[0].length - 1, close = findBalancedClose(stripped, open);
                if (close > open) recordExport(exportsMap, { name: m[1], kind: 'function', ...analyzeParams(stripped.slice(open + 1, close), 'go') });
            } else {
                const tm = /^(type|const|var)\s+([A-Z]\w*)\b/.exec(line);
                if (tm) recordExport(exportsMap, { name: tm[2], kind: tm[1], callable: false });
            }
        } else if (lang === 'rust') {
            const m = /^pub(?:\s*\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+([A-Za-z_]\w*)/.exec(line);
            if (m) {
                const open = skipOptionalGenerics(stripped, pos + m[0].length), close = findBalancedClose(stripped, open);
                if (close > open) recordExport(exportsMap, { name: m[1], kind: 'function', ...analyzeParams(stripped.slice(open + 1, close), 'rust') });
            } else {
                const im = /^pub(?:\s*\([^)]*\))?\s+(struct|enum|trait|type|const|static)\s+([A-Za-z_]\w*)\b/.exec(line);
                if (im) recordExport(exportsMap, { name: im[2], kind: im[1], callable: false });
            }
        } else if (lang === 'luau') {
            const lf = /^local\s+function\s+([A-Za-z_]\w*)\s*\(/.exec(line);
            if (lf) {
                const open = pos + lf[0].length - 1, close = findBalancedClose(stripped, open);
                if (close > open) locals.set(lf[1], { name: lf[1], kind: 'function', ...analyzeParams(stripped.slice(open + 1, close), 'luau') });
                return;
            }
            const tf = /^function\s+([A-Za-z_]\w*)([.:])([A-Za-z_]\w*)\s*\(/.exec(line);
            if (tf) {
                const open = pos + tf[0].length - 1, close = findBalancedClose(stripped, open);
                if (close > open) {
                    const b = tableFns.get(tf[1]) ?? tableFns.set(tf[1], new Map()).get(tf[1]);
                    b.set(tf[3], { name: tf[3], kind: 'function', ...analyzeParams(stripped.slice(open + 1, close), 'luau', { isMethod: tf[2] === ':' }) });
                }
                return;
            }
            const et = /^export\s+type\s+([A-Za-z_]\w*)\b/.exec(line);
            if (et) recordExport(exportsMap, { name: et[1], kind: 'type', callable: false });
        }
    });
    if (lang === 'python') {
        if (pyAll) for (const n of pyAll) recordExport(exportsMap, locals.get(n) ?? { name: n, kind: 'export', callable: false });
        else for (const [n, info] of locals) if (!n.startsWith('_')) recordExport(exportsMap, info);
    } else if (lang === 'luau') {
        const retTbl = /^return\s+([A-Za-z_]\w*)\s*$/m.exec(stripped);
        if (retTbl && tableFns.has(retTbl[1])) for (const info of tableFns.get(retTbl[1]).values()) recordExport(exportsMap, info);
        const retObj = /^return\s*\{/m.exec(stripped);
        if (retObj) {
            const open = stripped.indexOf('{', retObj.index), close = findBalancedClose(stripped, open, '{', '}');
            if (close > open) {
                for (const seg of splitTopLevel(stripped.slice(open + 1, close))) {
                    const kv = /^([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)$/.exec(seg.trim());
                    if (kv) recordExport(exportsMap, locals.has(kv[2]) ? { ...locals.get(kv[2]), name: kv[1] } : { name: kv[1], kind: 'export', callable: false });
                }
            }
        }
    }
    return exportsMap;
}

export function extractExportedSymbols(text, relFile = '') {
    const lang = langForFile(relFile);
    return lang === 'js' || lang === 'generic' ? extractJsExports(text) : extractSimpleLangExports(text, lang);
}

/** Forms that declare a name others can import but that extractExportedSymbols does not list. */
const DECLARATIONS = {
    python: (n) => `\\b(?:def|class)\\s+${n}\\b|\\bimport\\b.*\\b${n}\\b|^[ \\t]*(?:\\w+\\s*,\\s*)*${n}\\s*(?:[=:,)]|$)|\\bimport\\s*\\*|^def\\s+__getattr__\\b`,
    go: (n) => `^(?:func|type|const|var)\\s+(?:\\w+\\s*,\\s*)*${n}\\b|^[ \\t]+(?:\\w+\\s*,\\s*)*${n}\\b`,
    rust: (n) => `^[ \\t]*pub\\b(?:\\([^)]*\\))?[^;=(]*(?:\\b${n}\\b|\\*)`,
    luau: (n) => `(?:^|[{,;])\\s*(?:\\w+\\s*\\.\\s*)?${n}\\s*=|\\bfunction\\s+\\w+\\s*[.:]\\s*${n}\\b|\\breturn\\s+require\\s*\\(|\\bsetmetatable\\s*\\(`,
};

/** The text without function and class bodies, whose names nobody can import. */
function dropBodies(text, lang) {
    if (lang === 'python') {
        let bodyIndent = null;
        return text.split('\n').filter((line) => {
            const indent = line.search(/\S/);
            if (indent < 0 || (bodyIndent !== null && indent > bodyIndent)) return false;
            bodyIndent = /^\s*(?:async\s+def|def|class)\b/.test(line) ? indent : null;
            return true;
        }).join('\n');
    }
    if (lang !== 'go' && lang !== 'rust') return text;
    let out = '', pos = 0;
    for (let open; (open = text.indexOf('{', pos)) >= 0;) {
        const close = findBalancedClose(text, open, '{', '}', lang);
        if (close < 0) break;
        const isPathList = text.slice(open - 2, open) === '::';
        out += text.slice(pos, isPathList ? close + 1 : open) + (isPathList ? '' : ';');
        pos = close + 1;
    }
    return out + text.slice(pos);
}

/** Whether a class may still have a member that extractExportedSymbols did not find, as a field or from a parent. */
function mayHaveMember(text, symbol) {
    const [className, member] = symbol.split('.');
    const head = new RegExp(`\\bclass\\s+${escapeRegExp(className)}\\b([^{]*)\\{`).exec(text);
    const close = head ? findBalancedClose(text, head.index + head[0].length - 1, '{', '}') : -1;
    if (close < 0 || /\bextends\b/.test(head[1]) || text.includes(`${className}.prototype`)) return true;
    const n = escapeRegExp(member);
    return new RegExp(`(?<![\\w$.])${n}(?![\\w$])|\\bthis\\.${n}\\s*=(?!=)`).test(text.slice(head.index, close));
}

/** Whether this text may still export `name` itself. False only when it certainly does not. */
export function mayStillExport(text, file, name, { afterExports = extractExportedSymbols(text, file), beforeExports } = {}) {
    if (afterExports.has(name)) return true;
    const lang = langForFile(file), stripped = stripCommentsPreserveLines(text, lang), unknown = afterExports.get('*');
    if (unknown) {
        // `module.exports = app` did not take over the name if it was there before the edit and nothing adds the name to an object.
        const n = escapeRegExp(name), isAdded = new RegExp(`(?:[.{,]\\s*|["'\`])${n}(?![\\w$])|(?<![\\w$])${n}\\s*[:,}]`);
        if (unknown.source !== beforeExports?.get('*')?.source || isAdded.test(stripped)) return true;
    }
    if (name.includes('.')) return mayHaveMember(stripped, name);
    const declares = DECLARATIONS[lang]?.(escapeRegExp(name));
    return Boolean(declares) && new RegExp(declares, 'm').test(dropBodies(stripped, lang));
}
