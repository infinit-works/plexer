/** Whether code elsewhere can use a definition, with a rule for each language. */
import { findChild } from "./lang-helpers.js";
import { field, named } from "../types/nodes.js";

const modifier = (node, type = "visibility_modifier") => findChild(node, type)?.text.trim() ?? "";
const listedModifier = (node, type) => modifier(findChild(node, "modifiers"), type);

function* parentsOf(node) {
    for (let parent = node.parent; parent; parent = parent.parent) yield parent;
}

function* namedBefore(node) {
    for (let sibling = node.previousNamedSibling; sibling; sibling = sibling.previousNamedSibling) yield sibling;
}

// ── TypeScript and JavaScript ────────────────────────────────────────────────

const isBlock = ({ type, parent }) => type === "statement_block" && !/^(?:internal_)?module$/.test(parent.type);

function tsExported(node) {
    let child = node;
    for (const parent of parentsOf(node)) {
        if (parent.type === "export_statement") return true;
        if (
            parent.type === "assignment_expression" &&
            field(parent, "right") === child &&
            /^exports\.[^.]+$|^module\.exports(?:\.|$)/.test(field(parent, "left").text)
        )
            return true;
        if (isBlock(parent)) return false;
        child = parent;
    }
    return false;
}

/** The default export of a file. The members of a class in `export default` are not. */
export function tsDefaultExported(node) {
    for (const parent of parentsOf(node)) {
        if (parent.type === "export_statement") return parent.children.some(({ type }) => type === "default");
        if (/^class(?:_body)?$|class_declaration$/.test(parent.type) || isBlock(parent)) return false;
    }
    return false;
}

// ── Other languages ──────────────────────────────────────────────────────────

/** Java: `protected` counts, because a subclass in another package can use it. */
function javaExported(node) {
    if (node.type === "enum_constant") return true;
    const declared = /^(?:field|constant)_declaration$/.test(node.parent.type) ? node.parent : node,
        modifiers = findChild(declared, "modifiers")?.children ?? [];
    if (/^(?:interface|annotation_type)_body$/.test(declared.parent.type))
        return !modifiers.some(({ type }) => type === "private");
    return modifiers.some(({ type }) => type === "public" || type === "protected");
}

const isPub = (node) => modifier(node).startsWith("pub");

/**
 * Rust: what is `pub`, macros with `#[macro_export]`, and the items of a `pub trait` and of what implements a trait.
 */
function rustExported(node) {
    if (isPub(node)) return true;
    if (node.type === "macro_definition") {
        for (const sibling of namedBefore(node)) {
            if (sibling.type !== "attribute_item") break;
            if (/\bmacro_export\b/.test(sibling.text)) return true;
        }
    }
    for (const parent of parentsOf(node)) {
        if (parent.type === "impl_item") return Boolean(field(parent, "trait"));
        if (parent.type === "trait_item") return isPub(parent);
        if (parent.type === "function_item" || parent.type === "mod_item") return false;
    }
    return false;
}

const isStatic = (node) =>
    named(node).some(({ type, text }) => type === "storage_class_specifier" && text.trim() === "static");

/** C and C++: what is neither `static`, nor private in a class, nor in a function or an unnamed namespace. */
function cExported(node) {
    let declared = node;
    while (declared.parent && declared.type.endsWith("_declarator")) declared = declared.parent;
    for (const parent of parentsOf(declared)) {
        if (parent.type === "compound_statement") return false;
        if (parent.type === "namespace_definition" && !field(parent, "name")) return false;
        if (parent.type !== "field_declaration_list") continue;
        const access =
            namedBefore(declared).find(({ type }) => type === "access_specifier")?.text ??
            (parent.parent.type === "class_specifier" ? "private" : "public");
        return !access.startsWith("private") && cExported(parent.parent);
    }
    const inner =
        declared.type === "template_declaration"
            ? named(declared).find(({ type }) => type !== "template_parameter_list")
            : declared;
    return !isStatic(inner);
}

/** C#: `protected` and `internal` count, and without a modifier a member is private, except in an interface. */
function cSharpExported(node) {
    const modifiers = node.children.filter(({ type }) => type === "modifier").map(({ text }) => text.trim());
    if (modifiers.includes("private")) return false;
    return (
        modifiers.some((one) => /^(?:public|protected|internal)$/.test(one)) ||
        !/^(?:class|struct|record)_declaration$/.test(node.parent?.parent?.type)
    );
}

/** Ruby: `private` hides the methods after it, and `private :save` or `private def save` the one it names. */
function rubyExported(node) {
    if (node.type !== "method") return true;
    const body = parentsOf(node).find(({ type }) => type === "body_statement"),
        name = field(node, "name").text;
    let isPrivate = false;
    for (const one of named(body)) {
        if (
            one.type === "identifier" &&
            one.startIndex < node.startIndex &&
            /^(?:private|protected|public)$/.test(one.text)
        )
            isPrivate = one.text !== "public";
        if (one.type !== "call" || !/^(?:private|protected)$/.test(field(one, "method")?.text)) continue;
        if (named(field(one, "arguments")).some((argument) => argument.text === `:${name}` || argument === node))
            return false;
    }
    return !isPrivate;
}

const isZigPub = (node) => node.children.some(({ type }) => type === "pub");

function zigExported(node) {
    if (isZigPub(node)) return true;
    for (const parent of parentsOf(node)) {
        if (/^(?:source_file|statement|(?:struct|enum|union)_declaration)$/.test(parent.type)) return false;
        if (isZigPub(parent)) return true;
    }
    return false;
}

/** R: what has `@export` in its comment, or without such a comment what does not start with a dot. */
function rExported(node, name, { rR6Access }) {
    if (rR6Access) return rR6Access !== "private";
    const comment = [];
    for (
        let one = node.previousSibling;
        one?.type === "comment" && one.text.startsWith("#'");
        one = one.previousSibling
    )
        comment.push(one.text);
    return comment.length ? comment.some((line) => /^#'\s*@export\b/.test(line)) : !name.startsWith(".");
}

const OBJC_PUBLIC =
    /^(?:class_interface|protocol_declaration|method_declaration|method_definition|class_implementation)$/;

const RULES = {
    typescript: tsExported,
    tsx: tsExported,
    python: (_node, name) => !name.startsWith("_"),
    go: (_node, name) => /^\p{Lu}/u.test(name.slice(name.lastIndexOf(".") + 1)),
    java: javaExported,
    kotlin: (node) => /^(?:public)?$/.test(listedModifier(node)),
    swift: (node) => !/^(?:file)?private$/.test(listedModifier(node)),
    php: (node) => /^(?:public)?$/.test(modifier(node)),
    r: rExported,
    rust: rustExported,
    c: cExported,
    cpp: cExported,
    cuda: cExported,
    objc: (node) => OBJC_PUBLIC.test(node.type) || cExported(node),
    c_sharp: cSharpExported,
    ruby: rubyExported,
    scala: (node) => !listedModifier(node, "access_modifier").startsWith("private"),
    dart: (_node, name) => !name.startsWith("_"),
    zig: zigExported,
    elixir: (node) => !/^def(?:macro|guard|n)?p$/.test(field(node, "target")?.text),
    solidity: (node) => !/^(?:private|internal)$/.test(modifier(node, "visibility")),
    gleam: (node) => modifier(node).startsWith("pub"),
};

export const isExported = (language, node, name, context = {}) => RULES[language]?.(node, name, context) ?? true;
