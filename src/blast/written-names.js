/**
 * What an edit can have put in place of a definition in a way that the links do not know, as with `setattr(Store,
 * "save", store)`. A name that is written like that is not proven to be gone.
 */
import { field } from "../graph/types/nodes.js";

/** Languages where dynamic code can attach members to an existing object or module at runtime. */
const DYNAMIC_LANG = /\.(?:[cm]?[jt]sx?|pyi?|rb|luau?)$/;

/**
 * Code that genuinely injects names across the whole file or module regardless of holder (e.g., Ruby metaprogramming,
 * Python `globals()`/`exec()`, C++ `using namespace`). Receiver-scoped dynamic writes (`arr[i] = v`, `setattr(obj, ...)`,
 * `Object.assign(target, ...)`, Luau `setmetatable(t, mt)`, Python `@decorator class Foo`) are tracked per holder below
 * so an unrelated local array write never silences removed exports in the rest of the file.
 */
const FILE_WIDE_ADDS = [
    [/\.pyi?$/, /\b(?:globals|locals|vars|exec)\s*\(|\bsys\.modules\b/],
    [
        /\.rb$/,
        /\b(?:send|include|extend|prepend|define_method|define_singleton_method|const_set|(?:class|module|instance)_(?:eval|exec)|(?:Class|Module|Struct)\.new)\b|\battr_\w+[\s(]+\*/,
    ],
    [/\.(?:cpp|cc|cxx|hpp|hh|hxx|h)$/, /\busing\s+namespace\b/],
];

const JS_TS = /\.[cm]?[jt]sx?$/;
const PYTHON = /\.pyi?$/;
const LUAU = /\.luau?$/;

const DEFINITION =
    /^(?:(?:async_)?(?:function|method|class|abstract_class|interface|struct|trait|protocol|module|constructor)_(?:definition|declaration|item)|method|singleton_method|class|module)$/;
const nameIn = (text) => /[\p{L}_$][\p{L}\p{N}_$]*(?=["'`?!]*$)/u.exec(text)?.[0];

const MEMBER =
    /^(?:member_expression|attribute|dot_index_expression|subscript|subscript_expression|bracket_index_expression)$/;
const isAssigned = ({ parent }, node) =>
    /^(?:assignment|assignment_expression|augmented_assignment|variable_list)$/.test(parent?.type) &&
    parent.namedChildren[0]?.id === node.id;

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

/** Names of tables/objects that serve as the file's exported module surface. */
function moduleExportNames(path, after) {
    const exported = new Set();
    if (LUAU.test(path)) {
        // `return M`, `return table.freeze(M)`, `return setmetatable(M, ...)`
        for (const m of after.matchAll(
            /^\s*return\s+(?:table\.freeze\s*\(\s*|setmetatable\s*\(\s*)?([A-Za-z_]\w*)(?:\s*[,)]|\s*(?:--.*)?$)/gm,
        ))
            exported.add(m[1]);
    } else if (JS_TS.test(path)) {
        exported.add("exports");
        for (const m of after.matchAll(/^\s*(?:export\s+default|module\.exports\s*=)\s+([A-Za-z_$][\w$]*)\s*;?\s*$/gm))
            exported.add(m[1]);
    }
    return exported;
}

/** Walks up the AST to find the enclosing class, interface, type alias, or assigned variable name. */
function enclosingHolder(node) {
    for (let at = node?.parent; at; at = at.parent) {
        if (/^(?:class|abstract_class|interface|type_alias)_(?:declaration|definition)$/.test(at.type))
            return field(at, "name")?.text ?? null;
        if (at.type === "variable_declarator") return field(at, "name")?.text ?? null;
        if (at.type === "assignment" || at.type === "assignment_expression") {
            const lhs = at.namedChildren[0]?.text;
            if (lhs) return receiverName(lhs);
        }
        if (at.type === "variable_assignment" || at.type === "local_variable_declaration") {
            const lhs = at.namedChildren[0]?.text;
            if (lhs) return receiverName(lhs);
        }
        if (/^(?:export_statement|return_statement)$/.test(at.type)) return "__module__";
    }
    return null;
}

/** Strips `.prototype` and extracts the base object/receiver identifier from an expression text. */
function receiverName(text) {
    const clean = String(text ?? "")
        .trim()
        .replace(/\.prototype\b/g, "");
    if (/^(?:module\.exports|exports)$/.test(clean)) return "__module__";
    const parts = clean.split(".");
    const last = parts.at(-1);
    return /^[A-Za-z_$][\w$]*$/.test(last ?? "") ? last : null;
}

/** True when a subscript/bracket key is statically known (a string or numeric literal). */
function isStaticBracketKey(node) {
    if (!node) return false;
    return /^(?:string|number|integer|float|template_string|string_literal)$/.test(node.type);
}

/** Records a dynamic-property target into either module-level or holder-scoped suppression. */
function recordTarget(targetText, node, moduleExports, dynamicHolders, markModule) {
    const raw = String(targetText ?? "").trim();
    if (!raw) return;
    if (/^(?:module\.exports|exports|globalThis|window|global)$/.test(raw)) {
        markModule();
        return;
    }
    if (/^(?:this|self|cls)$/.test(raw)) {
        const enc = enclosingHolder(node);
        if (enc === "__module__") markModule();
        else if (enc) dynamicHolders.add(enc);
        return;
    }
    const name = receiverName(raw);
    if (!name) return;
    if (name === "__module__" || moduleExports.has(name)) markModule();
    else dynamicHolders.add(name);
}

function collectLuauDynamicWrites(node, moduleExports, dynamicHolders, markModule) {
    const { type } = node;
    if (type === "bracket_index_expression" && isAssigned(node, node)) {
        const recv = field(node, "table") ?? node.namedChildren[0];
        const key = field(node, "field") ?? node.namedChildren[1];
        if (recv && !isStaticBracketKey(key)) recordTarget(recv.text, node, moduleExports, dynamicHolders, markModule);
        return;
    }
    if (type === "function_call") {
        const fn = field(node, "name") ?? node.namedChildren[0];
        if (fn?.text !== "setmetatable") return;
        const first = (field(node, "arguments") ?? node.namedChildren[1])?.namedChildren?.[0];
        if (!first) return;
        if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(first.text)) {
            recordTarget(first.text, node, moduleExports, dynamicHolders, markModule);
        } else {
            const enc = enclosingHolder(node);
            if (enc === "__module__") markModule();
            else if (enc) dynamicHolders.add(enc);
        }
        return;
    }
    if (
        (type === "field" || type === "dot_index_expression") &&
        (field(node, "name")?.text === "__index" || field(node, "field")?.text === "__index")
    ) {
        const target = type === "dot_index_expression" ? (field(node, "table") ?? node.namedChildren[0])?.text : null;
        if (target) recordTarget(target, node, moduleExports, dynamicHolders, markModule);
        else {
            const enc = enclosingHolder(node);
            if (enc === "__module__") markModule();
            else if (enc) dynamicHolders.add(enc);
        }
    }
}

function collectJsDynamicWrites(node, moduleExports, dynamicHolders, markModule) {
    const { type } = node;
    if (type === "subscript_expression" && isAssigned(node, node)) {
        const recv = field(node, "object") ?? node.namedChildren[0];
        const key = field(node, "index") ?? node.namedChildren[1];
        if (recv && !isStaticBracketKey(key)) recordTarget(recv.text, node, moduleExports, dynamicHolders, markModule);
        return;
    }
    if (type === "call_expression") {
        const fnText = field(node, "function")?.text ?? "";
        const m = /^Object\s*\.\s*(assign|defineProperty|defineProperties|setPrototypeOf|create)$/.exec(fnText);
        if (!m) return;
        const args = field(node, "arguments")?.namedChildren ?? [];
        if (m[1] !== "create" && args[0] && /^[A-Za-z_$][\w$.]*$/.test(args[0].text)) {
            recordTarget(args[0].text, node, moduleExports, dynamicHolders, markModule);
        }
        const enc = enclosingHolder(node);
        if (enc === "__module__") markModule();
        else if (enc) dynamicHolders.add(enc);
        return;
    }
    if (type === "class_heritage" && /\bextends\s+[\w$.]+(?:<[^>]*>)?\s*\(/.test(node.text)) {
        const enc = enclosingHolder(node);
        if (enc && enc !== "__module__") dynamicHolders.add(enc);
        return;
    }
    if (type === "computed_property_name" || type === "index_signature") {
        const enc = enclosingHolder(node);
        if (enc === "__module__") markModule();
        else if (enc) dynamicHolders.add(enc);
    }
}

function collectPythonDynamicWrites(node, moduleExports, dynamicHolders, markModule) {
    const { type } = node;
    if (type === "call" && field(node, "function")?.text === "setattr") {
        const first = field(node, "arguments")?.namedChildren?.[0];
        if (first && /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(first.text))
            recordTarget(first.text, node, moduleExports, dynamicHolders, markModule);
        else markModule();
        return;
    }
    if (type === "attribute" && field(node, "attribute")?.text === "__dict__") {
        const obj = field(node, "object")?.text;
        if (obj) recordTarget(obj, node, moduleExports, dynamicHolders, markModule);
        return;
    }
    if (type === "decorated_definition") {
        const def = field(node, "definition");
        const cls = def?.type === "class_definition" ? field(def, "name")?.text : null;
        if (cls) dynamicHolders.add(cls);
        return;
    }
    if (type === "class_definition" && /\bmetaclass\s*=/.test(field(node, "superclasses")?.text ?? "")) {
        const cls = field(node, "name")?.text;
        if (cls) dynamicHolders.add(cls);
    }
}

/** Checks a newly added AST node for holder-scoped dynamic member attachment (JS/TS, Python, Luau). */
function collectDynamicWrites(node, path, moduleExports, dynamicHolders, markModule) {
    if (LUAU.test(path)) collectLuauDynamicWrites(node, moduleExports, dynamicHolders, markModule);
    else if (JS_TS.test(path)) collectJsDynamicWrites(node, moduleExports, dynamicHolders, markModule);
    else if (PYTHON.test(path)) collectPythonDynamicWrites(node, moduleExports, dynamicHolders, markModule);
}

/** Tells for a name, and for what had it, whether the new lines of an edit can give it to that again. */
export function writtenAgain(path, [before, after], tree) {
    const lines = newLines(before, after),
        names = new Set(),
        handled = new Set(),
        dynamicHolders = new Set();
    const [, fileWide] = FILE_WIDE_ADDS.find(([isIt]) => isIt.test(path)) ?? [];
    if (fileWide?.test(lines.map((line) => line ?? "").join("\n"))) return () => true;
    const isDynamicLang = DYNAMIC_LANG.test(path);
    const moduleExports = moduleExportNames(path, after);
    let moduleDynamic = false;
    const markModule = () => {
        moduleDynamic = true;
    };
    const visit = (node) => {
        if (/comment/.test(node.type)) return;
        const isNew = lines.slice(node.startPosition.row, node.endPosition.row + 1).some((line) => line !== null);
        if (!isNew) return;
        if (isDynamicLang) collectDynamicWrites(node, path, moduleExports, dynamicHolders, markModule);
        node.namedChildren.forEach(visit);
        const name = node.namedChildCount && !/string/.test(node.type) ? null : nameIn(node.text);
        if (!name || lines[node.startPosition.row] === null) return;
        const isDefined = DEFINITION.test(node.parent?.type) && field(node.parent, "name")?.id === node.id;
        if (!isDefined && isGiven(node, path)) names.add(name);
        if (isHandled(node)) handled.add(name);
    };
    if (tree) visit(tree);
    return (name, holder) =>
        moduleDynamic ||
        names.has(name) ||
        Boolean(holder && (dynamicHolders.has(holder) || (isDynamicLang && handled.has(holder))));
}
