/**
 * Proactive Zero-FP Breaking-Contract Oracle & Speculative RAM Pre-Warm Cache
 * (`src/blast/contract-oracle.js`).
 */
import { readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { isFileLikeNode, tryRealpath } from '../util/fs.js';
import { escapeRegExp, normalizeRelFile, spanRange } from '../util/spans.js';

const MAX_ORACLE_FILE_BYTES = 2 * 1024 * 1024;
const CALLER_RELATIONS = new Set(['imports', 'calls', 'uses', 'references', 'reexports']);
const DIRECT_CALL_RELATIONS = new Set(['calls', 'uses', 'references']);
const JS_SKIP_METHODS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'super', 'new', 'typeof', 'delete', 'void', 'await', 'yield']);
const EXT_LANG = Object.freeze({
    '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'js',
    '.ts': 'js', '.mts': 'js', '.cts': 'js', '.tsx': 'js',
    '.py': 'python', '.pyi': 'python', '.go': 'go', '.rs': 'rust',
    '.luau': 'luau', '.lua': 'luau',
});

const langForFile = (relFile) => EXT_LANG[extname(String(relFile ?? '')).toLowerCase()] ?? 'generic';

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

function blankLuauComment(text, i, out) {
    const n = text.length;
    const isLong = text.slice(i + 2, i + 4) === '[[';
    const rawEnd = isLong ? text.indexOf(']]', i + 4) : text.indexOf('\n', i);
    const end = rawEnd >= 0 ? rawEnd + (isLong ? 2 : 1) : n;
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

function copyTripleQuotedPython(text, i, out) {
    const n = text.length, ch = text[i], q3 = ch + ch + ch;
    out[i++] = ch; out[i++] = ch; out[i++] = ch;
    while (i < n && text.slice(i, i + 3) !== q3) {
        if (text[i] === '\\' && i + 1 < n) { out[i] = text[i]; out[i + 1] = text[i + 1]; i += 2; continue; }
        out[i] = text[i]; i++;
    }
    for (let k = 0; k < 3 && i < n; k++) out[i++] = ch;
    return i;
}

function copyQuotedLiteral(text, i, out, lang) {
    const n = text.length, q = text[i];
    out[i++] = q;
    while (i < n && text[i] !== q) {
        if (text[i] === '\\' && (q !== '`' || lang === 'js') && i + 1 < n) {
            out[i] = text[i]; out[i + 1] = text[i + 1]; i += 2; continue;
        }
        if (text[i] === '\n' && q !== '`') break;
        out[i] = text[i]; i++;
    }
    if (i < n) out[i] = text[i++];
    return i;
}

function stripCommentsPreserveLines(text, lang) {
    const n = text.length, out = new Array(n);
    const isPy = lang === 'python', isLuau = lang === 'luau', isSlash = !isPy && !isLuau;
    for (let i = 0; i < n;) {
        const ch = text[i], next = text[i + 1] ?? '';
        if ((isPy && ch === '#') || (isSlash && ch === '/' && next === '/')) {
            while (i < n && text[i] !== '\n') out[i++] = ' ';
            continue;
        }
        if (isLuau && ch === '-' && next === '-') { i = blankLuauComment(text, i, out); continue; }
        if (isSlash && ch === '/' && next === '*') { i = blankSlashBlockComment(text, i, out); continue; }
        if (isPy && (ch === '"' || ch === "'") && next === ch && text[i + 2] === ch) {
            i = copyTripleQuotedPython(text, i, out);
            continue;
        }
        if (ch === '"' || ch === "'" || (ch === '`' && (lang === 'js' || lang === 'go'))) {
            i = copyQuotedLiteral(text, i, out, lang);
            continue;
        }
        out[i] = ch; i++;
    }
    return out.join('');
}

function maskLineStringsAndComments(line, lang) {
    const n = line.length, out = new Array(n);
    const isPy = lang === 'python', isLuau = lang === 'luau', isSlash = !isPy && !isLuau;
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
        if (ch === '"' || ch === "'" || (ch === '`' && (lang === 'js' || lang === 'go'))) {
            const q = ch;
            out[i++] = q;
            let closed = false;
            while (i < n) {
                if (line[i] === '\\' && (q !== '`' || lang === 'js') && i + 1 < n) { out[i++] = ' '; out[i++] = ' '; continue; }
                if (line[i] === q) { out[i++] = q; closed = true; break; }
                out[i++] = ' ';
            }
            if (!closed) return null;
            continue;
        }
        out[i++] = ch;
    }
    return out.join('');
}

function findBalancedClose(text, openIdx, openCh = '(', closeCh = ')') {
    if (openIdx < 0 || text[openIdx] !== openCh) return -1;
    let depth = 0;
    for (let i = openIdx; i < text.length; i++) {
        const ch = text[i];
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

function splitTopLevel(str, opts = {}) {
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

function analyzeParams(rawParams, lang, { isMethod = false } = {}) {
    const params = splitTopLevel(rawParams, { trackAngles: lang === 'js' || lang === 'rust' || lang === 'luau' });
    let minRequiredArgs = 0, sawOptOrRest = false, hasRest = false, fixedCount = 0;

    for (let idx = 0; idx < params.length; idx++) {
        let p = params[idx].trim();
        if (!p) continue;
        if (lang === 'js') {
            p = p.replace(/^(?:(?:public|private|protected|readonly|override)\s+)+/, '').trim();
            if (idx === 0 && /^this(?:\s*:|$)/.test(p)) continue;
            if (p.startsWith('...')) { hasRest = sawOptOrRest = true; continue; }
            const eqIdx = findTopLevelChar(p, '='), colIdx = findTopLevelChar(p, ':');
            const lhs = (colIdx >= 0 && (eqIdx < 0 || colIdx < eqIdx) ? p.slice(0, colIdx) : (eqIdx >= 0 ? p.slice(0, eqIdx) : p)).trim();
            if (eqIdx >= 0 || lhs.endsWith('?')) { sawOptOrRest = true; fixedCount++; continue; }
        } else if (lang === 'python') {
            if (p === '/' || p === '*' || (isMethod && idx === 0 && /^(?:self|cls)(?:\s*:|$)/.test(p))) continue;
            if (p.startsWith('*')) { hasRest = sawOptOrRest = true; continue; }
            if (findTopLevelChar(p, '=') >= 0) { sawOptOrRest = true; fixedCount++; continue; }
        } else if (lang === 'go') {
            if (/(?:^|\s)\.\.\./.test(p)) { hasRest = sawOptOrRest = true; continue; }
        } else if (lang === 'rust') {
            if (isMethod && idx === 0 && /^(?:&\s*(?:mut\s+)?)?(?:mut\s+)?self(?:\s*:|$)/.test(p)) continue;
            if (p === '...') { hasRest = sawOptOrRest = true; continue; }
        } else if (lang === 'luau') {
            if (p === '...' || p.startsWith('...')) { hasRest = sawOptOrRest = true; continue; }
            const colIdx = findTopLevelChar(p, ':');
            const lhs = (colIdx >= 0 ? p.slice(0, colIdx) : p).trim(), rhs = colIdx >= 0 ? p.slice(colIdx + 1).trim() : '';
            if (lhs.endsWith('?') || rhs.endsWith('?') || findTopLevelChar(p, '=') >= 0) { sawOptOrRest = true; fixedCount++; continue; }
        } else {
            if (p.startsWith('...') || p.startsWith('*')) { hasRest = sawOptOrRest = true; continue; }
            if (findTopLevelChar(p, '=') >= 0 || p.endsWith('?')) { sawOptOrRest = true; fixedCount++; continue; }
        }
        fixedCount++;
        if (!sawOptOrRest) minRequiredArgs++;
    }
    return { callable: true, minRequiredArgs, hasRest, maxArgs: hasRest ? Infinity : fixedCount };
}

function recordExport(map, info) {
    const prev = map.get(info.name);
    if (!prev || (!prev.callable && info.callable)) { map.set(info.name, info); return; }
    if (prev.callable && info.callable) {
        prev.minRequiredArgs = Math.min(prev.minRequiredArgs, info.minRequiredArgs);
        prev.hasRest = prev.hasRest || info.hasRest;
        prev.maxArgs = Math.max(prev.maxArgs, info.maxArgs);
    }
}

function parseJsCallableRhs(text, eqIdx) {
    let i = eqIdx + 1;
    while (i < text.length && /\s/.test(text[i])) i++;
    const rest = text.slice(i);
    const fnM = /^(?:async\s+)?function\s*\*?\s*(?:[A-Za-z_$]\w*)?/.exec(rest);
    if (fnM) {
        const open = skipOptionalGenerics(text, i + fnM[0].length), close = findBalancedClose(text, open);
        if (close > open) return analyzeParams(text.slice(open + 1, close), 'js');
    }
    const asyncM = /^(?:async\s+)?/.exec(rest);
    const arrowOpen = skipOptionalGenerics(text, i + (asyncM ? asyncM[0].length : 0));
    if (text[arrowOpen] === '(') {
        const close = findBalancedClose(text, arrowOpen);
        if (close > arrowOpen && /^\s*(?::[\s\S]{0,120}?)?=>/.test(text.slice(close + 1, close + 160))) {
            return analyzeParams(text.slice(arrowOpen + 1, close), 'js');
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
        const sig = analyzeParams(body.slice(open + 1, close), 'js', { isMethod: true });
        if (m[3] === 'constructor') ctorSig = sig;
        else if (m[1] !== 'private' && m[1] !== 'protected' && !m[2] && !m[3].startsWith('#') && !JS_SKIP_METHODS.has(m[3])) {
            recordExport(exportsMap, { name: `${className}.${m[3]}`, bareName: m[3], kind: 'method', isMethod: true, ...sig });
        }
        i = close;
    }
    return ctorSig;
}

function parseJsTopLevelDecl(line, pos, { stripped, exportsMap, locals, aliases }) {
    const fnM = /^[ \t]*(export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$]\w*)/.exec(line);
    if (fnM) {
        const open = skipOptionalGenerics(stripped, pos + fnM[0].length), close = findBalancedClose(stripped, open);
        if (close > open) {
            const info = { name: fnM[2], kind: 'function', ...analyzeParams(stripped.slice(open + 1, close), 'js') };
            locals.set(fnM[2], info);
            if (fnM[1]) recordExport(exportsMap, info);
            return true;
        }
    }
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
        const close = brace >= 0 && brace < pos + 400 ? findBalancedClose(stripped, brace, '{', '}') : -1;
        const ctor = isExp && close > brace ? extractJsClassMembers(stripped.slice(brace + 1, close), name, exportsMap) : null;
        const info = ctor ? { name, kind: 'class', ...ctor } : { name, kind: 'class', callable: false };
        locals.set(name, info);
        if (isExp) recordExport(exportsMap, info);
        return true;
    }
    const typeM = /^[ \t]*export\s+(?:declare\s+)?(interface|type|enum)\s+([A-Za-z_$]\w*)\b/.exec(line);
    if (typeM) {
        recordExport(exportsMap, { name: typeM[2], kind: typeM[1], callable: false });
        return true;
    }
    return false;
}

function parseJsExportForm(line, pos, { stripped, exportsMap, aliases, exportLists }) {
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
    const cjsProp = /^[ \t]*(?:module\.)?exports\.([A-Za-z_$]\w*)\s*=/.exec(line);
    if (cjsProp) {
        const rhs = parseJsCallableRhs(stripped, pos + cjsProp[0].length - 1);
        if (rhs?.callable) recordExport(exportsMap, { name: cjsProp[1], kind: 'function', ...rhs });
        else if (rhs?.aliasOf) aliases.push({ isExp: true, name: cjsProp[1], target: rhs.aliasOf });
        else recordExport(exportsMap, { name: cjsProp[1], kind: 'const', callable: false });
        return;
    }
    if (/^[ \t]*module\.exports\s*=\s*\{/.test(line)) {
        const open = stripped.indexOf('{', pos), close = findBalancedClose(stripped, open, '{', '}');
        if (close > open) {
            for (const seg of splitTopLevel(stripped.slice(open + 1, close))) {
                const kv = /^([A-Za-z_$]\w*)(?:\s*:\s*([A-Za-z_$]\w*))?$/.exec(seg.trim());
                if (kv) exportLists.push({ localName: kv[2] || kv[1], expName: kv[1] });
            }
        }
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

function extractJsExports(text) {
    const stripped = stripCommentsPreserveLines(text, 'js');
    const exportsMap = new Map(), locals = new Map(), aliases = [], exportLists = [];
    const state = { stripped, exportsMap, locals, aliases, exportLists };
    let depth = 0;

    forEachLine(stripped, (line, pos, end) => {
        if (depth === 0 && !parseJsTopLevelDecl(line, pos, state)) {
            parseJsExportForm(line, pos, state);
        }
        depth = advanceBraceDepth(stripped, pos, end, depth);
    });

    for (const a of aliases) {
        const tgt = locals.get(a.target);
        if (tgt?.callable) { const info = { ...tgt, name: a.name }; locals.set(a.name, info); if (a.isExp) recordExport(exportsMap, info); }
    }
    for (const { localName, expName } of exportLists) {
        const tgt = locals.get(localName);
        recordExport(exportsMap, tgt ? { ...tgt, name: expName } : { name: expName, kind: 'export', callable: false });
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
                if (close > open) locals.set(m[1], { name: m[1], kind: 'function', ...analyzeParams(stripped.slice(open + 1, close), 'python') });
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

function parseJsImportBindings({ lines, matchesTarget, siteSet, findLineIn, namedBindings, namespaceAliases }) {
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i].trim();
        if (!/^(?:import|export)\b/.test(raw) && !/\brequire\s*\(/.test(raw)) continue;
        let stmt = lines[i], endIdx = i;
        if (/^(?:import|export)\b/.test(raw) && !/\bfrom\s+['"]/.test(stmt)) {
            while (endIdx + 1 < lines.length && endIdx - i < 12) {
                stmt += `\n${lines[++endIdx]}`;
                if (/\bfrom\s+['"]/.test(lines[endIdx]) || lines[endIdx].includes(';')) break;
            }
        }
        const fromM = /\bfrom\s+['"]([^'"]+)['"]/.exec(stmt) || /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/.exec(stmt);
        const atSite = siteSet ? [...siteSet].some((s) => s >= i + 1 && s <= endIdx + 1) : false;
        if ((!fromM && !atSite) || (fromM && !matchesTarget(fromM[1]) && !atSite)) { i = endIdx; continue; }
        const nsM = /\*\s+as\s+([A-Za-z_$]\w*)/.exec(stmt);
        if (nsM) namespaceAliases.push({ ns: nsM[1], line: i + 1 });
        const open = stmt.indexOf('{'), close = open >= 0 ? findBalancedClose(stmt, open, '{', '}') : -1;
        if (close > open) {
            const isReq = /\brequire\s*\(/.test(stmt);
            const bindingRe = isReq ? /^([A-Za-z_$]\w*)(?:\s*:\s*([A-Za-z_$]\w*))?$/ : /^([A-Za-z_$]\w*)(?:\s+as\s+([A-Za-z_$]\w*))?$/;
            for (const part of stmt.slice(open + 1, close).split(',')) {
                const clean = part.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim().replace(/^type\s+/, '');
                const bm = bindingRe.exec(clean);
                if (bm && !namedBindings.has(bm[1])) namedBindings.set(bm[1], { localName: bm[2] || bm[1], line: findLineIn(bm[1], i, endIdx) });
            }
        }
        i = endIdx;
    }
}

function parsePythonImportBindings({ lines, matchesTarget, siteSet, findLineIn, namedBindings }) {
    for (let i = 0; i < lines.length; i++) {
        const m = /^\s*from\s+([A-Za-z0-9_.]+)\s+import\s+(.+)$/.exec(lines[i]);
        if (!m || (!matchesTarget(m[1]) && !siteSet?.has(i + 1))) continue;
        let rhs = m[2], endIdx = i;
        if (rhs.includes('(') && !rhs.includes(')')) {
            while (endIdx + 1 < lines.length && endIdx - i < 12) {
                rhs += `\n${lines[++endIdx]}`;
                if (lines[endIdx].includes(')')) break;
            }
        }
        for (const part of rhs.replace(/[()]/g, '').split(',')) {
            const pm = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(part);
            if (pm && !namedBindings.has(pm[1])) namedBindings.set(pm[1], { localName: pm[2] || pm[1], line: findLineIn(pm[1], i, endIdx) });
        }
        i = endIdx;
    }
}

function parseRustImportBindings({ lines, stem, siteSet, namedBindings }) {
    for (let i = 0; i < lines.length; i++) {
        const m = /^\s*(?:pub\s+)?use\s+([^;]+);/.exec(lines[i]);
        if (!m || (!m[1].includes(stem) && !siteSet?.has(i + 1))) continue;
        const open = m[1].indexOf('{'), close = open >= 0 ? m[1].indexOf('}', open) : -1;
        const parts = close > open ? m[1].slice(open + 1, close).split(',') : [m[1].split('::').pop() ?? ''];
        for (const part of parts) {
            const pm = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(part);
            if (pm && !namedBindings.has(pm[1])) namedBindings.set(pm[1], { localName: pm[2] || pm[1], line: i + 1 });
        }
    }
}

function parseImportBindings(lines, lang, targetRel, siteLines = null) {
    const namedBindings = new Map(), namespaceAliases = [];
    const stem = targetRel.replace(/\.[^./]+$/, '').split('/').pop() ?? '', base = targetRel.split('/').pop() ?? '';
    const matchesTarget = (spec) => {
        if (!spec || !stem) return false;
        const norm = String(spec).replace(/\\/g, '/');
        return norm === base || norm === stem || norm.endsWith(`/${base}`) || norm.endsWith(`/${stem}`)
            || norm.endsWith(`/${stem}.js`) || norm.endsWith(`/${stem}.ts`) || norm.endsWith(`/${stem}.mjs`) || norm.endsWith(`.${stem}`);
    };
    const siteSet = siteLines?.length ? new Set(siteLines) : null;
    const findLineIn = (orig, from, to) => {
        const re = new RegExp(`\\b${escapeRegExp(orig)}\\b`);
        for (let idx = from; idx <= to; idx++) if (re.test(lines[idx])) return idx + 1;
        return from + 1;
    };
    const ctx = { lines, stem, matchesTarget, siteSet, findLineIn, namedBindings, namespaceAliases };

    if (lang === 'js' || lang === 'generic') parseJsImportBindings(ctx);
    else if (lang === 'python') parsePythonImportBindings(ctx);
    else if (lang === 'rust') parseRustImportBindings(ctx);
    else if (lang === 'go' && stem) namespaceAliases.push({ ns: stem, line: 1 });
    return { namedBindings, namespaceAliases };
}

function isSpreadArg(arg, lang) {
    const t = arg.trim();
    if (!t) return false;
    return lang === 'python' ? t.startsWith('*') : lang === 'go' ? t.endsWith('...') : lang === 'luau' ? t === '...' : t.startsWith('...');
}

function inspectArityCallOnLine(rawLine, callNames, namespaceAliases, { allowDotCall = false, isClass = false, lang = 'js', requiredArgs }) {
    const masked = maskLineStringsAndComments(rawLine, lang);
    if (!masked) return null;
    const trimmed = masked.trim();
    if (!trimmed || /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\b|class\b|def\b|fn\b|func\b|pub\s+fn\b|local\s+function\b)/.test(trimmed)) return null;
    const nsSet = new Set((namespaceAliases ?? []).map((a) => a.ns));

    for (const callName of callNames) {
        if (!callName || new RegExp(`\\b${escapeRegExp(callName)}\\s*\\.\\s*(?:apply|call|bind)\\s*\\(`).test(masked)) continue;
        const callRe = new RegExp(`(?:^|[^A-Za-z0-9_$])(${escapeRegExp(callName)})\\s*\\(`, 'g');
        for (let m; (m = callRe.exec(masked)) !== null;) {
            const nameStart = m.index + m[0].indexOf(m[1]), openParen = m.index + m[0].length - 1;
            const before = masked.slice(0, nameStart).trimEnd();
            if (isClass) { if (!/\bnew$/.test(before)) continue; }
            else {
                if (/(?:\bfunction|\bdef|\bfn|\bfunc|\bclass)$/.test(before)) continue;
                if (before.endsWith('.') || before.endsWith(':')) {
                    const obj = /([A-Za-z_$]\w*)\s*[.:]$/.exec(before)?.[1] ?? '';
                    if (!allowDotCall && !(obj && nsSet.has(obj))) continue;
                }
            }
            const closeParen = findBalancedClose(masked, openParen);
            if (closeParen < 0) continue;
            const rawArgs = masked.slice(openParen + 1, closeParen).trim();
            const args = rawArgs ? splitTopLevel(rawArgs) : [];
            if (args.some((a) => isSpreadArg(a, lang))) continue;
            if (args.length < requiredArgs) return { observedArgs: args.length, requiredArgs };
        }
    }
    return null;
}

function buildContractOracleContext(rootDir, normRel, graph) {
    const nodes = graph.nodes ?? [], edges = graph.edges ?? [];
    const byId = graph._byId ?? new Map(nodes.map((n) => [n.id, n]));
    const fileNodes = graph._nodesByPath?.get(normRel) ?? nodes.filter((n) => normalizeRelFile(n.path) === normRel);
    const inEdgesOf = (id) => (graph._inEdges ? (graph._inEdges.get(id) ?? []) : edges.filter((e) => e.target === id));
    const resolveSrc = (e) => {
        const srcNode = byId.get(e.source);
        const srcFile = normalizeRelFile(srcNode?.path || (typeof e.source === 'string' ? e.source.split('#')[0].split('::')[0] : ''));
        return { srcNode, srcFile };
    };
    const fileNodeIds = new Set([normRel, ...fileNodes.filter(isFileLikeNode).map((n) => n.id)]);
    const fileInEdges = [...fileNodeIds].flatMap(inEdgesOf).filter((e) => e && e.confidence !== 'interface_dispatch' && (e.relation === 'imports' || e.relation === 'reexports'));

    const diskCache = new Map(), bindCache = new Map();
    const readCaller = (srcFile) => {
        if (!srcFile || srcFile === normRel) return null;
        if (diskCache.has(srcFile)) return diskCache.get(srcFile);
        let lines = null;
        try {
            const raw = readFileSync(join(rootDir, srcFile), 'utf8');
            if (Buffer.byteLength(raw, 'utf8') <= MAX_ORACLE_FILE_BYTES) lines = raw.split(/\r?\n/);
        } catch { /* missing/unreadable */ }
        diskCache.set(srcFile, lines);
        return lines;
    };
    const getBindings = (srcFile, siteLines = null) => {
        const k = `${srcFile}::${siteLines?.join(',') ?? ''}`;
        if (bindCache.has(k)) return bindCache.get(k);
        const lines = readCaller(srcFile);
        const res = lines ? parseImportBindings(lines, langForFile(srcFile), normRel, siteLines) : { namedBindings: new Map(), namespaceAliases: [] };
        bindCache.set(k, res);
        return res;
    };
    const symEdgesFor = (symName, relSet) => {
        const ids = new Set([`${normRel}#${symName}`, `${normRel}::${symName}`]);
        for (const n of fileNodes) {
            if (isFileLikeNode(n)) continue;
            if (n.id === `${normRel}#${symName}` || n.id === `${normRel}::${symName}` || n.name === symName) ids.add(n.id);
        }
        return [...ids].flatMap(inEdgesOf).filter((e) => e && e.confidence !== 'interface_dispatch' && relSet.has(e.relation));
    };
    const candidateLinesFor = (e, srcNode, total) => {
        if (Array.isArray(e.sites) && e.sites.length) return e.sites.map(Number).filter((ln) => ln >= 1 && ln <= total);
        const r = srcNode?.span ? spanRange(srcNode.span) : null;
        const start = r ? Math.max(1, r.start) : 1, end = r ? Math.min(total, r.end) : total;
        return Array.from({ length: Math.max(0, end - start + 1) }, (_, idx) => start + idx);
    };
    return { fileInEdges, resolveSrc, readCaller, getBindings, symEdgesFor, candidateLinesFor };
}

function findRemovedExportCallers(ctx, { symName, bareName, beforeInfo, maxCallersPerFinding }) {
    const callers = [], seen = new Set(), seenFiles = new Set();
    const add = (file, line, relation) => {
        if (callers.length >= maxCallersPerFinding || seen.has(`${file}:${line}`)) return;
        seen.add(`${file}:${line}`); seenFiles.add(file); callers.push({ file, line, relation });
    };
    for (const e of ctx.symEdgesFor(symName, CALLER_RELATIONS)) {
        if (callers.length >= maxCallersPerFinding) break;
        const { srcNode, srcFile } = ctx.resolveSrc(e), lines = ctx.readCaller(srcFile);
        if (!lines) continue;
        const cLang = langForFile(srcFile);
        const alias = !beforeInfo.isMethod ? ctx.getBindings(srcFile).namedBindings.get(symName)?.localName : null;
        const nameRes = [bareName, ...(alias && alias !== bareName ? [alias] : [])].map((n) => new RegExp(`\\b${escapeRegExp(n)}\\b`));
        const hitLn = ctx.candidateLinesFor(e, srcNode, lines.length).find((ln) => {
            const m = maskLineStringsAndComments(lines[ln - 1], cLang);
            return Boolean(m && nameRes.some((re) => re.test(m)));
        });
        if (hitLn) add(srcFile, hitLn, e.relation);
    }
    if (beforeInfo.isMethod || callers.length >= maxCallersPerFinding) return callers;
    for (const e of ctx.fileInEdges) {
        if (callers.length >= maxCallersPerFinding) break;
        const { srcFile } = ctx.resolveSrc(e);
        if (seenFiles.has(srcFile)) continue;
        const lines = ctx.readCaller(srcFile);
        if (!lines) continue;
        const { namedBindings, namespaceAliases } = ctx.getBindings(srcFile, e.sites);
        const named = namedBindings.get(symName);
        if (named) { add(srcFile, named.line, e.relation); continue; }
        if (!namespaceAliases.length) continue;
        const cLang = langForFile(srcFile);
        const nsRes = namespaceAliases.map((a) => new RegExp(`\\b${escapeRegExp(a.ns)}\\s*\\.\\s*${escapeRegExp(symName)}\\b`));
        for (let ln = 1; ln <= lines.length; ln++) {
            const m = maskLineStringsAndComments(lines[ln - 1], cLang);
            if (m && nsRes.some((re) => re.test(m))) { add(srcFile, ln, 'references'); break; }
        }
    }
    return callers;
}

function findArityBreakCallers(ctx, { symName, bareName, afterInfo, maxCallersPerFinding }) {
    const callers = [], seen = new Set();
    const add = (file, line, observedArgs) => {
        if (callers.length >= maxCallersPerFinding || seen.has(`${file}:${line}`)) return;
        seen.add(`${file}:${line}`); callers.push({ file, line, observedArgs, requiredArgs: afterInfo.minRequiredArgs });
    };
    for (const e of ctx.symEdgesFor(symName, DIRECT_CALL_RELATIONS)) {
        if (callers.length >= maxCallersPerFinding) break;
        const { srcNode, srcFile } = ctx.resolveSrc(e), lines = ctx.readCaller(srcFile);
        if (!lines) continue;
        const cLang = langForFile(srcFile);
        const bindings = !afterInfo.isMethod ? ctx.getBindings(srcFile) : { namedBindings: new Map(), namespaceAliases: [] };
        const alias = bindings.namedBindings.get(symName)?.localName;
        const callNames = [bareName, ...(alias && alias !== bareName ? [alias] : [])];
        for (const ln of ctx.candidateLinesFor(e, srcNode, lines.length)) {
            if (callers.length >= maxCallersPerFinding) break;
            const hit = inspectArityCallOnLine(lines[ln - 1], callNames, bindings.namespaceAliases, { allowDotCall: true, isClass: afterInfo.kind === 'class', lang: cLang, requiredArgs: afterInfo.minRequiredArgs });
            if (hit) add(srcFile, ln, hit.observedArgs);
        }
    }
    if (afterInfo.isMethod || callers.length >= maxCallersPerFinding) return callers;
    for (const e of ctx.fileInEdges) {
        if (callers.length >= maxCallersPerFinding) break;
        const { srcFile } = ctx.resolveSrc(e), lines = ctx.readCaller(srcFile);
        if (!lines) continue;
        const cLang = langForFile(srcFile), bindings = ctx.getBindings(srcFile, e.sites), named = bindings.namedBindings.get(symName);
        if (!named && !bindings.namespaceAliases.length) continue;
        const callNames = named ? [named.localName] : [symName];
        for (let ln = 1; ln <= lines.length && callers.length < maxCallersPerFinding; ln++) {
            const hit = inspectArityCallOnLine(lines[ln - 1], callNames, bindings.namespaceAliases, { allowDotCall: false, isClass: afterInfo.kind === 'class', lang: cLang, requiredArgs: afterInfo.minRequiredArgs });
            if (hit) add(srcFile, ln, hit.observedArgs);
        }
    }
    return callers;
}

export function detectBreakingContracts(rootDir, relFile, beforeText, afterText, graph, { maxFindings = 4, maxCallersPerFinding = 3 } = {}) {
    if (!rootDir || !relFile || !beforeText || !afterText || !graph || beforeText === afterText) return [];
    if (Buffer.byteLength(beforeText, 'utf8') > MAX_ORACLE_FILE_BYTES || Buffer.byteLength(afterText, 'utf8') > MAX_ORACLE_FILE_BYTES) return [];

    const normRel = normalizeRelFile(relFile), lang = langForFile(normRel);
    if (stripCommentsPreserveLines(beforeText, lang).replace(/\s+/g, '') === stripCommentsPreserveLines(afterText, lang).replace(/\s+/g, '')) return [];

    const beforeExports = extractExportedSymbols(beforeText, normRel);
    if (!beforeExports.size) return [];
    const afterExports = extractExportedSymbols(afterText, normRel);
    const ctx = buildContractOracleContext(rootDir, normRel, graph);

    const findings = [];
    for (const [symName, beforeInfo] of beforeExports) {
        if (findings.length >= maxFindings) break;
        const afterInfo = afterExports.get(symName), bareName = beforeInfo.bareName || symName;

        if (!afterInfo) {
            const callers = findRemovedExportCallers(ctx, { symName, bareName, beforeInfo, maxCallersPerFinding });
            if (callers.length) findings.push({ kind: 'removed_export', symbol: symName, file: normRel, reason: 'removed export', callers });
            continue;
        }
        if (!beforeInfo.callable || !afterInfo.callable || !(afterInfo.minRequiredArgs > beforeInfo.minRequiredArgs)) continue;
        const callers = findArityBreakCallers(ctx, { symName, bareName, afterInfo, maxCallersPerFinding });
        if (callers.length) {
            findings.push({
                kind: 'arity_break', symbol: symName, file: normRel,
                beforeMinArgs: beforeInfo.minRequiredArgs, afterMinArgs: afterInfo.minRequiredArgs,
                reason: `requires ${afterInfo.minRequiredArgs} args, was ${beforeInfo.minRequiredArgs}`, callers,
            });
        }
    }
    return findings;
}

export function formatContractBreaks(findings, { maxBytes = 420 } = {}) {
    if (!Array.isArray(findings) || !findings.length) return null;
    const cap = Math.max(48, Number.isFinite(maxBytes) ? maxBytes : 420);
    const lines = [];
    let used = 0;

    for (const f of findings) {
        if (lines.length >= 2) break;
        const callers = Array.isArray(f?.callers) ? f.callers : [];
        if (!callers.length) continue;
        let reason = f.reason || 'removed export', callerStrs = callers.map((c) => `${c.file}:L${c.line}`);
        if (f.kind === 'arity_break') {
            const obs = new Set(callers.map((c) => c.observedArgs));
            if (obs.size === 1) reason = `needs ${f.afterMinArgs} args, got ${callers[0].observedArgs}`;
            else { reason = `needs ${f.afterMinArgs} args`; callerStrs = callers.map((c) => `${c.file}:L${c.line} (got ${c.observedArgs})`); }
        }
        const prefix = `⚠ contract break: ${f.symbol} (${reason}) -> `, kept = [];
        for (const cs of callerStrs) {
            const cand = `${prefix}${[...kept, cs].join(', ')}`;
            if (used + (lines.length ? 1 : 0) + Buffer.byteLength(cand, 'utf8') > cap) break;
            kept.push(cs);
        }
        if (!kept.length) {
            if (!lines.length) {
                let t = `${prefix}${callerStrs[0]}`;
                while (t.length > 1 && Buffer.byteLength(`${t}…`, 'utf8') > cap) t = t.slice(0, -1);
                lines.push(`${t}…`);
            }
            break;
        }
        const line = `${prefix}${kept.join(', ')}`;
        used += (lines.length ? 1 : 0) + Buffer.byteLength(line, 'utf8');
        lines.push(line);
    }
    return lines.length ? lines.join('\n') : null;
}

const defaultCompute = (_absRoot, _editGen, _graphRev, ctx) => ({
    blastSummary: ctx?.blastSummary ?? null,
    coupledTests: Array.isArray(ctx?.coupledTests) ? ctx.coupledTests : [],
    healthAlerts: Array.isArray(ctx?.healthAlerts) ? ctx.healthAlerts : [],
});

export function createSpeculativeOracle({ maxRepos = 8, debounceMs = 120, computeFn = null } = {}) {
    const cap = Math.max(1, Number(maxRepos) || 8), delay = Math.max(0, Number(debounceMs) || 0);
    const compute = typeof computeFn === 'function' ? computeFn : defaultCompute;
    const cache = new Map(), pending = new Map(), latestGen = new Map(), epochs = new Map();
    const stats = { hits: 0, misses: 0, warms: 0, staleDiscards: 0 };
    let clearEpoch = 0;

    const keyOf = (absRoot) => { const r = resolve(String(absRoot ?? '')); return tryRealpath(r) || r; };
    const cancelPending = (key) => {
        const p = pending.get(key);
        if (!p) return;
        if (p.timer) clearTimeout(p.timer);
        if (p.immediate) clearImmediate(p.immediate);
        pending.delete(key);
    };
    const runWarm = async (key, editGen, graphRev, ctx, epoch, myClear) => {
        const stale = () => clearEpoch !== myClear || epochs.get(key) !== epoch || latestGen.get(key) !== editGen;
        if (stale()) { stats.staleDiscards++; return; }
        let res;
        try {
            res = await Promise.resolve().then(() => compute(key, editGen, graphRev, ctx));
        } catch (err) {
            if (err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) throw err;
            return;
        }
        if (stale()) { stats.staleDiscards++; return; }
        cache.delete(key);
        cache.set(key, {
            ...(res && typeof res === 'object' ? res : {}),
            blastSummary: res?.blastSummary ?? null,
            coupledTests: Array.isArray(res?.coupledTests) ? res.coupledTests : [],
            healthAlerts: Array.isArray(res?.healthAlerts) ? res.healthAlerts : [],
            editGen, graphRev: graphRev ?? null, computedAt: Date.now(),
        });
        while (cache.size > cap) cache.delete(cache.keys().next().value);
        stats.warms++;
    };

    return {
        scheduleWarm(absRoot, editGen, graphRev = null, ctx = null) {
            if (!absRoot) return false;
            const key = keyOf(absRoot), prevGen = latestGen.get(key);
            if (typeof editGen === 'number' && typeof prevGen === 'number' && editGen < prevGen) { stats.staleDiscards++; return false; }
            cancelPending(key);
            latestGen.set(key, editGen);
            const epoch = (epochs.get(key) || 0) + 1, myClear = clearEpoch;
            epochs.set(key, epoch);
            const slot = { timer: null, immediate: null };
            slot.timer = setTimeout(() => {
                slot.timer = null;
                slot.immediate = setImmediate(() => {
                    if (pending.get(key) === slot) pending.delete(key);
                    void runWarm(key, editGen, graphRev, ctx, epoch, myClear);
                });
                slot.immediate?.unref?.();
            }, delay);
            slot.timer?.unref?.();
            pending.set(key, slot);
            return true;
        },
        getCached(absRoot, editGen, graphRev = null) {
            if (!absRoot) { stats.misses++; return null; }
            const key = keyOf(absRoot), entry = cache.get(key);
            if (entry && entry.editGen === editGen && (graphRev === null || graphRev === undefined || entry.graphRev === graphRev)) {
                cache.delete(key); cache.set(key, entry); stats.hits++; return entry;
            }
            stats.misses++;
            return null;
        },
        invalidate(absRoot) {
            if (!absRoot) return;
            const key = keyOf(absRoot);
            cancelPending(key);
            epochs.set(key, (epochs.get(key) || 0) + 1);
            latestGen.delete(key);
            cache.delete(key);
        },
        clear() {
            clearEpoch++;
            for (const key of [...pending.keys()]) cancelPending(key);
            cache.clear(); latestGen.clear(); epochs.clear();
        },
        getStats: () => ({ ...stats, cachedRepos: cache.size }),
    };
}
