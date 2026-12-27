/**
 * What an edit can have put in place of a definition in a way that the links do not know, as with `setattr(Store,
 * "save", store)`. A name that is written like that is not proven to be gone.
 */
import { field } from "../graph/types/nodes.js";

/** Code that gives names to something while it runs, by the kind of file. */
const ADDS_NAMES = [
    [
        /\.[cm]?[jt]sx?$/,
        /\bObject\s*\.\s*(?:assign|defineProperty|defineProperties|setPrototypeOf|create)\b|\bextends\s+[\w$.]+(?:<[^>]*>)?\s*\(|[\w$)\]]\[(?!["'`\d])[^\]]+\]\s*=(?!=)|[{,;]\s*\[[^\]]+\]\s*[:(]|\[\s*\w+\s*:\s*(?:string|number|symbol)\s*\]\s*:/,
    ],
    [
        /\.pyi?$/,
        /\b(?:setattr|globals|locals|vars|exec)\s*\(|__dict__|\bsys\.modules\b|\bmetaclass\s*=|^\s*@.+\n(?:\s*@.+\n)*\s*class\b/m,
    ],
    [
        /\.rb$/,
        /\b(?:send|include|extend|prepend|define_method|define_singleton_method|const_set|(?:class|module|instance)_(?:eval|exec)|(?:Class|Module|Struct)\.new)\b|\battr_\w+[\s(]+\*/,
    ],
    [/\.luau?$/, /\bsetmetatable\b|\b__index\b|[\w)\]]\[(?!["'\d])[^\]]+\]\s*=(?!=)/],
    [/\.(?:cpp|cc|cxx|hpp|hh|hxx|h)$/, /\busing\s+namespace\b/],
];

const DEFINITION =
    /^(?:(?:async_)?(?:function|method|class|abstract_class|interface|struct|trait|protocol|module|constructor)_(?:definition|declaration|item)|method|singleton_method|class|module)$/;
const nameIn = (text) => /[\p{L}_$][\p{L}\p{N}_$]*(?=["'`?!]*$)/u.exec(text)?.[0];

const MEMBER =
    /^(?:member_expression|attribute|dot_index_expression|subscript|subscript_expression|bracket_index_expression)$/;
const isAssigned = ({ parent }, node) =>
    /^(?:assignment|assignment_expression|augmented_assignment|variable_list)$/.test(parent?.type) &&
    parent.namedChildren[0].id === node.id;

/**
 * Whether code writes a name to give it to something: a key, a member that it sets, a name in a string, or one for a
 * macro.
 */
function isGiven(node, path) {
    const { type, parent } = node;
    if (MEMBER.test(parent?.type))
        return isAssigned(parent, parent) || /_pattern$|^pattern_list$/.test(parent.parent?.type);
    if (parent?.type === "assignment" && parent.parent?.parent?.parent?.type === "class_definition")
        return isAssigned(node, node);
    // Nothing in Rust or Go makes a definition out of a string.
    if (/string/.test(type) && /\.(?:rs|go)$/.test(path)) return false;
    if (/string|symbol|^(?:shorthand_)?property_identifier/.test(type)) return true;
    // A Rust macro reads as a call. One that makes a definition is a line of its own.
    if (parent?.type === "arguments" && /ǃ$/.test(field(parent.parent, "function")?.text))
        return !/block/.test(parent.parent.parent?.parent?.type);
    return /^(?:token_tree|enumerator)$/.test(parent?.type) || /\.(?:c|h|cc|cpp|cxx|hh|hpp|hxx)$/.test(path);
}

/**
 * Whether code does something with a value, as in `Store.extra = 1` or `extend(Store)`. To make one or to name it as a
 * type is nothing.
 */
function isHandled(node) {
    const { parent } = node,
        isFirst = parent?.namedChildren[0]?.id === node.id;
    if (/^(?:arguments|argument_list)$/.test(parent?.type)) return true;
    if (parent?.type === "call") return field(parent, "receiver")?.id === node.id;
    return (MEMBER.test(parent?.type) && isFirst) || isAssigned(node, node);
}

/** The lines of a text that another one does not have. */
function newLines(before, after) {
    const known = Map.groupBy(
        before.split("\n").map((line) => line.trim()),
        (line) => line,
    );
    return after.split("\n").map((line) => (known.get(line.trim())?.pop() === undefined ? line : null));
}

/** Tells for a name, and for what had it, whether the new lines of an edit can give it to that again. */
export function writtenAgain(path, [before, after], tree) {
    const lines = newLines(before, after),
        names = new Set(),
        handled = new Set();
    const [, addsNames] = ADDS_NAMES.find(([isIt]) => isIt.test(path)) ?? [];
    if (addsNames?.test(lines.map((line) => line ?? "").join("\n"))) return () => true;
    const visit = (node) => {
        if (/comment/.test(node.type)) return;
        const isNew = lines.slice(node.startPosition.row, node.endPosition.row + 1).some((line) => line !== null);
        if (!isNew) return;
        node.namedChildren.forEach(visit);
        const name = node.namedChildCount && !/string/.test(node.type) ? null : nameIn(node.text);
        if (!name || lines[node.startPosition.row] === null) return;
        const isDefined = DEFINITION.test(node.parent?.type) && field(node.parent, "name")?.id === node.id;
        if (!isDefined && isGiven(node, path)) names.add(name);
        if (isHandled(node)) handled.add(name);
    };
    if (tree) visit(tree);
    return (name, holder) => names.has(name) || (Boolean(addsNames) && handled.has(holder));
}
