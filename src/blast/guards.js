/** What code checks at run time: arguments that a function throws without, and calls that a test expects to fail. */
import { field, named } from "../graph/types/nodes.js";

/** `!options`, `not options.get("rate")` or `options?.rate === undefined`: the parts of a condition that hold for something missing. */
const MISSING = /^(?:(?:!|not\s)\s*)?([\w$]+)(?:\??\.(?!get\()([\w$]+)|(?:\?\.)?\[["']([\w$]+)["']\]|\.get\(["']([\w$]+)["']\))?(\s*(?:===?\s*(?:undefined|null)|is\s+None))?$/;

function missingOf(part) {
    const text = part.trim().replace(/^\(+(.*?)\)+$/s, "$1"), [, name, ...rest] = MISSING.exec(text) ?? [], isNothing = rest.pop();
    return name && Boolean(isNothing) !== /^(?:!|not\s)/.test(text) ? [{ name, key: rest.find(Boolean) }] : [];
}

const firstIn = (node) => (/^(?:statement_block|block)$/.test(node?.type) ? named(node)[0] : node);

/** Whether only running the code tells what its functions need, as nothing checks their types before. */
export const hasDemands = (path) => /\.(?:[cm]?jsx?|pyi?)$/.test(path);

/** The conditions under which code throws, as text. */
export const checksIn = (text) => (text.match(/\bif\b[^\n]*?(?:\{\s*|:\s*|\)\s*)(?:throw|raise)\b/g) ?? []).join("\n");

/** What a JavaScript or Python function throws without, as `{ name, key }`, from the checks before its first `return`. */
export function demandsOf(code) {
    const found = [];
    for (const one of code ? named(code) : []) {
        if (one.type === "if_statement" && /^(?:throw|raise)_statement$/.test(firstIn(field(one, "consequence"))?.type)) {
            const condition = field(one, "condition").text;
            if (!/&&|\band\b/.test(condition)) found.push(...condition.replace(/^\((.*)\)$/s, "$1").split(/\|\||\bor\b/).flatMap(missingOf));
        } else if (/\breturn\b/.test(one.text)) break;
    }
    return found;
}

/** The top-level names of Node's own assertions, as after `import check from "node:assert/strict"`. */
function isNodeAssert(name, root) {
    const isIt = new RegExp(`(?<![\\w$.])${name.replaceAll("$", "\\$")}(?![\\w$]).*?(?:from|require\\s*\\()\\s*["'](?:node:)?assert(?:/strict)?["']`, "s");
    return root.namedChildren.some((one) => /^(?:import_statement|lexical_declaration|variable_declaration)$/.test(one.type) && isIt.test(one.text)) && !new RegExp(`\\b${name}\\.\\w+\\s*=(?!=)`).test(root.text);
}

const isShadowed = (name, node) => { for (let at = node.parent; at; at = at.parent) if (new RegExp(`(?<![\\w$.])${name.replaceAll("$", "\\$")}(?![\\w$])`).test(field(at, "parameters")?.text ?? "")) return true; return false; };

/** Whether a test expects this very call to fail, as in `assert.throws(() => cost(1))` or `with pytest.raises(TypeError): cost(1)`. */
export function isExpectedToFail(node) {
    let at = node.parent, root = node;
    if (/^(?:expression|return)_statement$/.test(at.type)) at = at.parent;
    if (/^(?:statement_block|block)$/.test(at.type)) { if (at.namedChildren.length > 1) return false; at = at.parent; }
    if (at.type === "with_statement") return /^with\s+(?:pytest\.raises|self\.assertRaises\w*)\s*\(/.test(at.text);
    const outer = at.parent?.type === "arguments" && at.type === "arrow_function" && at.parent.namedChildren[0] === at ? at.parent.parent : null, called = field(outer, "function")?.text;
    if (called === "expect") return /^(?:rejects|toThrow\w*)$/.test(field(outer.parent, "property")?.text);
    const [, name] = /^([\w$]+)\.(?:throws|rejects)$/.exec(called) ?? [];
    while (root.parent) root = root.parent;
    return Boolean(name) && !isShadowed(name, outer) && isNodeAssert(name, root);
}
