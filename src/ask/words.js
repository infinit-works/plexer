/**
 * The words each symbol can be found by. Extract workers call this once per file, right after parsing.
 *
 * A symbol owns the words of its name, class, path, the comment directly above it and its whole body. A class leaves
 * the lines of its members to them. Lines that belong to no symbol go to the node of the file itself.
 */
import { isGeneratedPath } from "../util/paths.js";
import { parseNodeSpan } from "../util/spans.js";
import { stemToken, tokenize } from "../util/tokenize.js";

export const CONTAINER_KINDS = new Set([
    "class",
    "struct",
    "trait",
    "interface",
    "impl",
    "object",
    "module",
    "enum",
    "namespace",
]);
/** One use in a name or path says more about a symbol than one use in its body. */
const NAME_WEIGHT = 3,
    PATH_WEIGHT = 2;
const MAX_WORD = 40;
/** Longer lines are data or minified code, and are not indexed. */
const MAX_LINE = 2000;
const MAX_COMMENT_LINES = 40;
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*|#(?!\[)|--)/;

/** Marks a file with text that is not indexed. No word contains a space. */
export const NOT_ALL_INDEXED = "not all indexed";
export const isCompound = (name) => /[a-z\d][A-Z]|[A-Z]{2}[a-z]|[A-Za-z\d]_+[A-Za-z\d]/.test(name);

/** The words of a text, and each compound name also as a whole: `readFile` gives "read", "file" and "readfile". */
export function searchWords(text) {
    const words = tokenize(text).map(stemToken);
    for (const [name] of String(text ?? "").matchAll(/\w+/g))
        if (isCompound(name)) words.push(name.replaceAll("_", "").toLowerCase());
    return words.filter((word) => word.length <= MAX_WORD);
}

/** Like `searchWords`, but a name made only of common words (`get`, `from`) stands for itself. */
export function nameWords(name) {
    const words = searchWords(name);
    return words.length || !name
        ? words
        : (String(name)
              .toLowerCase()
              .match(/[\w$]+/g) ?? []);
}

/**
 * Names a question writes like code: `in backticks`, called(), after.a dot, _private, inCompoundForm, or as its only
 * word.
 */
export function codeNames(text) {
    const names = new Set();
    for (const { 0: name, index } of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
        if (
            /[`.:#]/.test(text[index - 1] ?? "") ||
            text[index + name.length] === "(" ||
            /^[_$]/.test(name) ||
            isCompound(name) ||
            name === text.trim()
        )
            names.add(name);
    }
    return names;
}

/** The first line of the comment directly above a symbol, or of the symbol itself. */
export function startWithComment(span, lines) {
    let line = span.start;
    while (line > 1 && span.start - line < MAX_COMMENT_LINES && COMMENT_LINE.test(lines[line - 2] ?? "")) line--;
    return line;
}

/**
 * @param {object[]} nodes All nodes of one file.
 * @param {string} source The file's text.
 * @returns {{ ids: string[], lengths: number[], terms: string, hits: Uint32Array } | null} `hits` holds (symbol, term,
 * weight) triples.
 */
export function wordsOfFile(nodes, source) {
    const symbols = nodes
        .map((node) => ({ node, span: parseNodeSpan(node), isFile: node.id === node.path }))
        .filter(({ span }) => span)
        .sort((a, b) => a.span.start - b.span.start || b.span.end - a.span.end);
    if (!symbols.length) return null;
    const isGenerated = isGeneratedPath(symbols[0].node.path),
        lines = isGenerated ? [] : source.split("\n"),
        innermost = [],
        wordsAt = [];
    for (const symbol of symbols)
        if (!symbol.isFile)
            for (let line = startWithComment(symbol.span, lines); line <= symbol.span.end; line++)
                innermost[line] = symbol;
    const lineWords = (line) =>
        (wordsAt[line] ??= (lines[line - 1]?.length ?? 0) > MAX_LINE ? [] : searchWords(lines[line - 1]));

    const termIds = new Map(),
        ids = [],
        lengths = [],
        hits = [];
    const pathWords = searchWords(symbols[0].node.path);
    for (const symbol of symbols) {
        const { node, span, isFile } = symbol,
            weights = new Map();
        let length = 0;
        const add = (words, weight) => {
            length += words.length;
            for (const word of words) weights.set(word, (weights.get(word) ?? 0) + weight);
        };
        add(pathWords, PATH_WEIGHT);
        if (!isFile) {
            add(nameWords(node.name), NAME_WEIGHT);
            add(searchWords(node.owner), 1);
        }
        const keepsOwnLinesOnly = isFile || CONTAINER_KINDS.has(node.kind);
        for (let line = isFile ? 1 : startWithComment(span, lines); line <= span.end && line <= lines.length; line++) {
            if (!keepsOwnLinesOnly || innermost[line] === (isFile ? undefined : symbol)) add(lineWords(line), 1);
        }
        if (!ids.length && (isGenerated || lines.some((line) => line.length > MAX_LINE)))
            weights.set(NOT_ALL_INDEXED, 1);
        for (const [word, weight] of weights) {
            if (!termIds.has(word)) termIds.set(word, termIds.size);
            hits.push(ids.length, termIds.get(word), weight);
        }
        ids.push(node.id);
        lengths.push(length);
    }
    return { ids, lengths, terms: [...termIds.keys()].join("\n"), hits: Uint32Array.from(hits) };
}
