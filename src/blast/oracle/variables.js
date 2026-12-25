/**
 * What a variable holds, read from source text: where a name stands for something else, and which text a value is made of.
 */
import { escapeRegExp } from '../../util/spans.js';
import { findBalancedClose } from './exports.js';

export const lineAt = (text, index) => text.slice(0, index).split('\n').length;

const LITERAL_RE = /(["'`])((?:\\[^]|(?!\1)[^\\])*)\1/g;
export const literalsIn = (text) => [...text.matchAll(LITERAL_RE)].map((m) => m[2]).filter((literal) => literal && !/[\n\\]/.test(literal));

/** The strings of an expression that are not arguments of a call in it, each with its offset. */
export function outerLiterals(expression) {
    const found = [];
    let depth = 0;
    for (const m of expression.matchAll(new RegExp(`${LITERAL_RE.source}|([([{])|([)\\]}])`, 'g'))) {
        if (m[3]) depth++;
        else if (m[4]) depth--;
        else if (!depth) found.push({ text: m[2], at: m.index + 1 });
    }
    return found;
}

/** The text with its strings blanked, line breaks in them included, at the same length. */
const withoutStrings = (text) => text.replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1|`(?:\\[^]|[^\\`])*`/g, (literal) => literal[0] + 'x'.repeat(literal.length - 2) + literal[0]);

/** Blocks by their indentation, which reads the same in every language. */
function blocksOf(text) {
    const rows = [];
    for (const m of text.matchAll(/^([ \t]*)(.*)$/gm)) rows.push({ start: m.index, end: m.index + m[0].length, indent: m[2] ? m[1].length : Infinity });
    const rowAt = (at) => {
        let low = 0, high = rows.length - 1;
        while (low < high) {
            const middle = (low + high + 1) >> 1;
            if (rows[middle].start <= at) low = middle; else high = middle - 1;
        }
        return low;
    };
    const endBelow = (row, indent) => {
        while (row + 1 < rows.length && rows[row + 1].indent >= indent) row++;
        return rows[row].end;
    };
    return {
        rowStart: (at) => rows[rowAt(at)].start,
        /** The block a statement is in. */
        around(at) {
            let row = rowAt(at);
            const { indent } = rows[row], end = endBelow(row, indent);
            while (row > 0 && rows[row - 1].indent >= indent) row--;
            return { from: rows[row].start, to: end };
        },
        /** From a function or loop header to the end of its body. */
        under(at, headEnd) {
            const row = rowAt(headEnd);
            return { from: at, to: endBelow(row, rows[row].indent + 1) };
        },
    };
}

/** Where the header of a function ends, when the name at `at` is one of its parameters. Null when it is not. */
function parameterListEnd(text, at, name, lang) {
    if (/^\s*=>/.test(text.slice(at + name.length, at + name.length + 20))) return at + name.length;
    if (!/(?:[(,{[:]|\.\.\.)\s*$/.test(text.slice(Math.max(0, at - 80), at))) return null;
    if (/^\s*\./.test(text.slice(at + name.length, at + name.length + 20))) return null;
    let open = at - 1, inner = -1;
    for (let depth = 0; open >= 0 && at - open < 1000; open--) {
        if (')]}'.includes(text[open])) depth++;
        else if ('([{'.includes(text[open]) && depth-- === 0) {
            if (text[open] === '(') break;
            if (inner < 0) inner = open;
            depth = 0;
        }
    }
    if (text[open] !== '(') return null;
    // `{ name: other }` and `= { name }` give the name no value, and `(x: name)` is a type.
    if (inner < 0 ? /:\s*$/.test(text.slice(Math.max(0, at - 20), at)) : /=\s*$/.test(text.slice(Math.max(0, inner - 20), inner)) || /^\s*:/.test(text.slice(at + name.length, at + name.length + 20))) return null;
    const before = text.slice(Math.max(0, open - 80), open);
    if (/\b(?:if|while|switch|with|for|elif)\s*$/.test(before)) return null;
    const close = findBalancedClose(text, open, '(', ')', lang);
    if (close < 0) return null;
    const isFunction = lang === 'js' ? /^\s*(?::[^=;{(]+)?(?:=>|\{)/.test(text.slice(close + 1, close + 120)) : /\b(?:def\s+\w+|function\b[\w.: ]*)\s*$/.test(before);
    return isFunction ? close : null;
}

/** Every place that gives `name` a value, with the part of the text it holds for. */
function* rebindings(text, name, lang, blocks) {
    const id = `(?<![\\w$.])${escapeRegExp(name)}(?![\\w$])`;
    const keyword = lang === 'luau' ? 'local' : '(?:const|let|var)';
    const nothing = /^\s*(?:(?:null|undefined|None|nil)\b|\{\s*\})/, declared = new Set();
    if (lang !== 'python') {
        for (const m of text.matchAll(new RegExp(`\\b${keyword}\\s+(${id}|\\{[^{};]{0,1000}\\}|\\[[^[\\];]{0,1000}\\])\\s*(?::[^=;\\n]+)?=(?![=>])`, 'gd'))) {
            const inside = m[1].search(new RegExp(`${id}(?!\\s*:)`)), end = m.index + m[0].length;
            if (inside < 0) continue;
            const at = m.indices[1][0] + inside;
            declared.add(at);
            if (!nothing.test(text.slice(end, end + 40))) yield { at, ...blocks.around(m.index) };
        }
    }
    // A JSX prop and a field or argument of the same name are no assignment.
    const start = `(?:^|[;)]|\\b(?:else|then|do)\\b|=>${lang === 'js' ? '|\\{' : ''})[ \\t]*`;
    const value = `(?!["'{]|\\s*(?:null|undefined|None|nil)\\b|${lang === 'luau' ? '.*' : '\\s*[\\w$.]+'},[ \\t]*$|\\s*${escapeRegExp(name)}\\s*[}\\n])`;
    for (const m of text.matchAll(new RegExp(`${start}(${id})\\s*=(?![=>])${value}`, 'gmd'))) {
        const [at] = m.indices[1];
        if (!declared.has(at)) yield { at, from: at, to: blocks.around(at).to };
    }
    for (const m of text.matchAll(new RegExp(`\\bfor\\b[ \\t]*${lang === 'js' ? '(?:await[ \\t]*)?\\([ \\t]*(?:const|let|var)' : ''}[^=;()\\n]*?(${id})[^=;()\\n]*?\\s(?:of|in)\\b`, 'gd'))) {
        yield { at: m.indices[1][0], ...blocks.under(blocks.rowStart(m.index), m.index) };
    }
    for (const { index } of text.matchAll(new RegExp(id, 'g'))) {
        const end = parameterListEnd(text, index, name, lang);
        if (end !== null) yield { at: index, ...blocks.under(index, end) };
    }
}

/** Blanks `name` wherever it holds something other than what it is given at one of the `own` places. Keeps every position. */
export function hideRebound(text, name, own, lang) {
    const code = withoutStrings(text), bindings = [...rebindings(code, name, lang, blocksOf(code))].map((binding) => ({ ...binding, isOwn: own.has(binding.at) }));
    // A variable that is declared elsewhere keeps its value beyond the block that sets it.
    const isDeclaredHere = (at) => bindings.some((binding) => binding.at === at && binding.from < at);
    if ([...own].some((at) => !isDeclaredHere(at) && !bindings.some((binding) => binding.at === at && binding.from === at && parameterListEnd(code, at, name, lang) !== null))) {
        bindings.push({ from: -1, to: text.length, isOwn: true });
    }
    if (bindings.every(({ isOwn, from, to }) => isOwn && from <= 0 && to >= text.length)) return text;
    return text.replace(new RegExp(`(?<![\\w$.])${escapeRegExp(name)}(?![\\w$])`, 'g'), (word, at) => {
        let holds = null;
        for (const binding of bindings) if (binding.from <= at && at < binding.to && !(holds?.from > binding.from)) holds = binding;
        return own.has(at) || holds?.isOwn ? word : '#'.repeat(word.length);
    });
}

const TOKEN_RE = new RegExp(`${LITERAL_RE.source}|[([{]|[)\\]}]|;|\\n`, 'g');

/** Where an expression ends that starts at `from`. */
function expressionEnd(text, from) {
    TOKEN_RE.lastIndex = from;
    for (let depth = 0, m; (m = TOKEN_RE.exec(text)) && m.index - from < 8000;) {
        if (/^[([{]$/.test(m[0])) depth++;
        else if (/^[)\]}]$/.test(m[0])) { if (--depth < 0) return m.index; }
        else if (depth || m[1]) continue;
        else if (m[0] === ';' || !/^\s*(?:[.?:+)\]},]|\|\||&&)/.test(text.slice(m.index, m.index + 80)) && text.slice(from, m.index).trim()) return m.index;
    }
    return Math.min(text.length, from + 8000);
}

const SYNTAX = new Set(['const', 'let', 'var', 'function', 'async', 'await', 'return', 'new', 'typeof', 'of', 'for', 'if', 'else', 'true', 'false', 'null', 'undefined']);

/**
 * Follows the variables and functions of a JavaScript expression to the text they are made of.
 * The result has each piece with its offset, and the names that the file does not define.
 */
export function valueTracer(text) {
    const definitions = new Map();
    const definitionsOf = (name) => {
        if (!definitions.has(name)) {
            const id = escapeRegExp(name), start = new RegExp(`(?<![\\w$.])(?:(?:const|let|var)\\s+${id}\\s*(?:(?::[^=;\\n]+)?=(?!=)|of\\b)|function\\s+${id}\\s*(?=\\()|(${id})\\s*\\+=)`, 'g');
            definitions.set(name, [...text.matchAll(start)].map((m) => {
                const at = m.index + m[0].length, body = m[0].startsWith('function') ? text.indexOf('{', findBalancedClose(text, at)) : -1;
                return { at, adds: Boolean(m[1]), text: text.slice(at, body < 0 ? expressionEnd(text, at) : findBalancedClose(text, body, '{', '}') + 1) };
            }));
        }
        return definitions.get(name);
    };
    return (expression, at) => {
        const pieces = [{ text: expression, at }], seen = new Set(), unknown = new Set();
        for (const piece of pieces) {
            if (pieces.length > 40) break;
            const code = piece.text.replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, '""')
                .replace(/`(?:\\[^]|[^\\`])*`/g, (template) => [...template.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]).join(' '));
            const parameters = new Set([...code.matchAll(/(?:\(([^()]*)\)|([\w$]+))\s*(?:=>|\{)/g)].flatMap((m) => (m[1] ?? m[2]).match(/[\w$]+/g) ?? []));
            for (const [name] of code.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*(?!\s*:(?!:))/g)) {
                if (seen.has(name) || SYNTAX.has(name) || parameters.has(name)) continue;
                seen.add(name);
                const all = definitionsOf(name), nearest = all.findLast((definition) => !definition.adds && definition.at <= piece.at) ?? all.find((definition) => !definition.adds);
                if (!nearest) unknown.add(name);
                pieces.push(...[nearest, ...all.filter((definition) => definition.adds)].filter(Boolean));
            }
        }
        return { pieces, unknown, text: pieces.map((piece) => piece.text).join('\n') };
    };
}
