/**
 * What code checks at run time: what a function throws without, calls that a test expects to fail, and names that code
 * is ready to miss.
 */
import { field, named } from "../graph/types/nodes.js";
import { escapeRegExp } from "../util/spans.js";

/** A pattern for a name that is not the member of something. */
export const nameAlone = (name) => `(?<![\\w$.])${escapeRegExp(name)}(?![\\w$])`;

/**
 * `!options`, `not options.get("rate")` or `options?.rate === undefined`: the parts of a condition that hold for
 * something missing.
 */
const MISSING =
    /^(?:(?:!|not\s)\s*)?([\w$]+)(?:\??\.(?!get\()([\w$]+)|(?:\?\.)?\[["']([\w$]+)["']\]|\.get\(["']([\w$]+)["']\))?(\s*(?:===?\s*(?:undefined|null)|is\s+None))?$/;

function missingOf(part) {
    const text = part.trim().replace(/^\(+(.*?)\)+$/s, "$1"),
        [, name, ...rest] = MISSING.exec(text) ?? [],
        isNothing = rest.pop();
    return name && Boolean(isNothing) !== /^(?:!|not\s)/.test(text) ? [{ name, key: rest.find(Boolean) }] : [];
}

const firstIn = (node) => (/^(?:statement_block|block)$/.test(node?.type) ? named(node)[0] : node);

/** Whether only running the code tells what its functions need, as nothing checks their types before. */
export const hasDemands = (path) => /\.(?:[cm]?jsx?|pyi?)$/.test(path);

/** The conditions under which code throws, as text. */
export const checksIn = (text) => (text.match(/\bif\b[^\n]*?(?:\{\s*|:\s*|\)\s*)(?:throw|raise)\b/g) ?? []).join("\n");

/**
 * What a JavaScript or Python function throws without, as `{ name, key }`, from the checks before its first `return`.
 */
export function demandsOf(code) {
    const found = [],
        passed = [];
    // `options = { ...options }`
    const isGiven = ({ name }) => passed.some((text) => new RegExp(`${nameAlone(name)}[^\\n=]*=(?!=)`).test(text));
    for (const one of code ? named(code) : []) {
        if (
            one.type === "if_statement" &&
            /^(?:throw|raise)_statement$/.test(firstIn(field(one, "consequence"))?.type)
        ) {
            const condition = field(one, "condition").text;
            if (!/&&|\band\b/.test(condition))
                found.push(
                    ...condition
                        .replace(/^\((.*)\)$/s, "$1")
                        .split(/\|\||\bor\b/)
                        .flatMap(missingOf)
                        .filter((one) => !isGiven(one)),
                );
        } else if (/\breturn\b/.test(one.text)) break;
        else passed.push(one.text);
    }
    return found;
}

/** Whether a name stands for Node's own assertions, as after `import check from "node:assert/strict"`. */
function isNodeAssert(name, root) {
    const isIt = new RegExp(
        `${nameAlone(name)}.*?(?:from|require\\s*\\()\\s*["'](?:node:)?assert(?:/strict)?["']`,
        "s",
    );
    const isReplaced = new RegExp(`${nameAlone(name)}\\.\\w+\\s*=(?!=)`);
    const statements = root.namedChildren.filter(({ type }) =>
        /^(?:import_statement|lexical_declaration|variable_declaration)$/.test(type),
    );
    return statements.some(({ text }) => isIt.test(text)) && !isReplaced.test(root.text);
}

/** Whether a function around the code has a parameter with this name. */
function isShadowed(name, node) {
    const isIt = new RegExp(nameAlone(name));
    for (let at = node.parent; at; at = at.parent) if (isIt.test(field(at, "parameters")?.text ?? "")) return true;
    return false;
}

/**
 * Whether a test expects this very call to fail, as in `assert.throws(() => cost(1))` or `with
 * pytest.raises(TypeError): cost(1)`.
 */
export function isExpectedToFail(node) {
    let at = node.parent;
    if (/^(?:expression|return)_statement$/.test(at.type)) at = at.parent;
    if (/^(?:statement_block|block)$/.test(at.type)) {
        if (at.namedChildren.length > 1) return false;
        at = at.parent;
    }
    if (at.type === "with_statement") return /^with\s+(?:pytest\.raises|self\.assertRaises\w*)\s*\(/.test(at.text);
    if (at.type !== "arrow_function" || at.parent.type !== "arguments" || at.parent.namedChildren[0] !== at)
        return false;
    const outer = at.parent.parent,
        called = field(outer, "function")?.text;
    if (called === "expect") return /^(?:rejects|toThrow\w*)$/.test(field(outer.parent, "property")?.text);
    const [, name] = /^([\w$]+)\.(?:throws|rejects)$/.exec(called) ?? [];
    let root = outer;
    while (root.parent) root = root.parent;
    return Boolean(name) && !isShadowed(name, outer) && isNodeAssert(name, root);
}

/** The names that Python code imports in a `try`. It is ready for them to be missing. */
function triedNames(source) {
    const lines = source.split("\n"),
        names = new Set();
    for (const [i, line] of lines.entries()) {
        const [, indent, imported] = /^(\s+)from\s.*\simport\s+(.*)/.exec(line) ?? [];
        if (!indent) continue;
        const above = lines.slice(0, i).findLast((one) => one.trim() && /^\s*/.exec(one)[0].length < indent.length);
        if (/^\s*try\s*:/.test(above)) for (const name of imported.match(/\w+/g) ?? []) names.add(name);
    }
    return names;
}

/** Whether code without types first checks that something has a name. An assertion of it is no such check. */
function isAskedFirst(name, source) {
    if (!source.includes(name)) return false;
    const use = `[\\w$)\\]]\\s*(?:\\?\\.|\\.)\\s*${escapeRegExp(name)}(?![\\w$])`,
        key = `["'\`]${escapeRegExp(name)}["'\`]`;
    const asserted = "(?<!\\b(?:assert[\\w$.]*|expect)\\s*\\(?\\s*)";
    return new RegExp(
        [
            `${asserted}\\btypeof\\s+[\\w$.]*${use}`,
            `${use}\\s*(?:\\?\\.|\\?(?![.?])|\\?\\?|&&|\\|\\|)`,
            `(?:\\b(?:if|elif|while)\\b|&&|\\|\\||!|\\bnot\\b)\\s*\\(?\\s*!*[\\w$.]*${use}\\s*(?:\\)|&&|\\|\\||:)`,
            `${asserted}${key}\\s+in\\s`,
            `${asserted}\\bhasattr\\([^()]*,\\s*${key}`,
            `\\bgetattr\\([^()]*,\\s*${key}\\s*,`,
        ].join("|"),
    ).test(source);
}

/** Says for a name whether a file is ready for it to be missing. */
export function readyFor(path, source) {
    const tried = /\.pyi?$/.test(path) ? triedNames(source) : new Set(),
        isUntyped = /\.pyi?$/.test(path) || /\.[cm]?jsx?$/.test(path);
    return (name) => tried.has(name) || (isUntyped && isAskedFirst(name, source));
}
