/** Reads the comments, strings and brackets of source text where no syntax tree is at hand: in settings, commands and code inside strings. */
import { extname } from 'node:path';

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

/** The parts of a list between its commas, without those inside brackets and strings. */
export function splitTopLevel(text) {
    const parts = [''];
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i], end = /["'`]/.test(ch) ? skipQuoted(text, i) : i;
        if ('([{'.includes(ch)) depth++;
        else if (')]}'.includes(ch) && depth) depth--;
        if (ch === ',' && !depth) parts.push('');
        else parts[parts.length - 1] += text.slice(i, end + 1);
        i = end;
    }
    return parts.map((part) => part.trim()).filter(Boolean);
}
