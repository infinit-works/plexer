/**
 * Per-language symbol export/visibility predicates for Tier-1 and generic AST nodes.
 */

const isBlockBoundary = (p) =>
    p.type === "statement_block" && p.parent?.type !== "internal_module" && p.parent?.type !== "module";

const modText = (node, nested = true, type = "visibility_modifier") =>
    (nested ? node?.namedChildren?.find((c) => c.type === "modifiers") : node)
        ?.namedChildren?.find((c) => c.type === type)?.text?.trim();

function tsExported(node) {
    for (let cur = node, p = node?.parent; p; cur = p, p = p.parent) {
        if (p.type === "export_statement") return true;
        if (p.type === "assignment_expression" && p.childForFieldName("right")?.id === cur?.id) {
            const left = p.childForFieldName("left");
            const lt = left?.type === "member_expression" ? (left.text ?? "") : "";
            if (left?.childForFieldName("object")?.text === "exports" || lt === "module.exports" || lt.startsWith("module.exports."))
                return true;
        }
        if (isBlockBoundary(p)) return false;
    }
    return false;
}

/** TS/JS: true when an enclosing `export_statement` carries the `default` modifier. */
export function tsDefaultExported(node) {
    for (let p = node?.parent; p; p = p.parent) {
        if (p.type === "export_statement") return p.children.some((c) => c.type === "default");
        if (isBlockBoundary(p)) return false;
    }
    return false;
}

function rExported(node, name, ctx) {
    if (ctx?.rR6Access != null) return ctx.rR6Access !== "private";
    let sawRoxygen = false;
    let exported = false;
    for (let sib = node?.previousNamedSibling; sib?.type === "comment"; sib = sib.previousNamedSibling) {
        const text = sib.text.trim();
        if (!text.startsWith("#'")) break;
        sawRoxygen = true;
        if (/^#'\s*@export\b/.test(text)) exported = true;
    }
    return sawRoxygen ? exported : !name.startsWith(".");
}

function javaExported(node) {
    if (!node) return false;
    if (node.type === "enum_constant") return true;
    const pType = node.parent?.type;
    const target = node.type === "variable_declarator" && (pType === "field_declaration" || pType === "constant_declaration") ? node.parent : node;
    const mods = target.namedChildren?.find((c) => c.type === "modifiers")?.children;
    const cType = target.parent?.type;
    if (cType === "interface_body" || cType === "annotation_type_body") return !mods?.some((c) => c.type === "private");
    return Boolean(mods?.some((c) => c.type === "public" || c.type === "protected"));
}

const rustHasPub = (node) => (modText(node, false) ?? "").startsWith("pub");

/** Rust: `pub`/`pub(...)` items, `#[macro_export]` macros, trait `impl` items, or items in `pub trait`. */
export function rustExported(node) {
    if (!node) return false;
    if (rustHasPub(node)) return true;
    const prev = node.type === "macro_definition" ? node.previousNamedSibling : null;
    if (prev?.type === "attribute_item" && /\bmacro_export\b/.test(prev.text)) return true;
    for (let p = node.parent; p; p = p.parent) {
        if (p.type === "impl_item") return Boolean(p.childForFieldName?.("trait"));
        if (p.type === "trait_item") return rustHasPub(p);
        if (p.type === "function_item" || p.type === "mod_item") return false;
    }
    return false;
}

const hasStaticSpec = (n) =>
    Boolean(n?.namedChildren?.some((c) => c.type === "storage_class_specifier" && c.text.trim() === "static"));

/** C/C++: top-level or named-namespace definitions without `static` linkage (plus non-private class/struct members). */
export function cCppExported(node, _ctx) {
    if (!node) return false;
    let decl = node;
    while (decl?.parent && /_declarator$/.test(decl.type)) decl = decl.parent;
    for (let p = decl.parent; p; p = p.parent) {
        if (p.type === "compound_statement") return false;
        if (p.type === "field_declaration_list") {
            let memberOk = p.parent?.type !== "class_specifier";
            for (let sib = decl.previousNamedSibling; sib; sib = sib.previousNamedSibling) {
                if (sib.type === "access_specifier") {
                    memberOk = sib.text.replace(/:$/, "").trim() !== "private";
                    break;
                }
            }
            return memberOk && cCppExported(p.parent, _ctx);
        }
        if (p.type === "namespace_definition" && !p.childForFieldName?.("name")
            && !p.namedChildren?.some((c) => c.type === "namespace_identifier" || c.type === "nested_namespace_specifier")) return false;
    }
    const target = decl.type === "template_declaration"
        ? (decl.namedChildren?.find((c) => c.type !== "template_parameter_list") ?? decl)
        : decl;
    return !hasStaticSpec(target) && !(decl.parent?.type === "template_declaration" && hasStaticSpec(decl.parent));
}

const CSHARP_CONTAINERS = new Set(["class_declaration", "struct_declaration", "interface_declaration", "record_declaration"]);
const CSHARP_MOD_TYPES = new Set(["modifier", "public", "private", "protected", "internal"]);
const ZIG_STOP_TYPES = new Set(["source_file", "struct_declaration", "enum_declaration", "union_declaration", "statement"]);
const ELIXIR_PRIVATE = new Set(["defp", "defmacrop", "defguardp", "defnp"]);
const OBJC_PUBLIC = new Set(["class_interface", "protocol_declaration", "method_declaration", "method_definition", "class_implementation"]);

function cSharpExported(node) {
    if (!node) return true;
    const mods = (node.children ?? []).filter((c) => CSHARP_MOD_TYPES.has(c.type)).map((c) => c.text.trim().toLowerCase());
    if (mods.includes("private")) return false;
    if (mods.includes("public") || mods.includes("protected") || mods.includes("internal")) return true;
    return !(node.parent?.type === "declaration_list" && CSHARP_CONTAINERS.has(node.parent.parent?.type));
}

function zigExported(node) {
    if (!node) return false;
    if (node.children?.some((c) => c.type === "pub" || (!c.isNamed && c.text === "pub")) || /^\s*pub\b/.test(node.text ?? "")) return true;
    for (let p = node.parent; p && !ZIG_STOP_TYPES.has(p.type); p = p.parent) {
        if (/^\s*pub\b/.test(p.text ?? "")) return true;
    }
    return false;
}

const GENERIC_RULES = {
    rust: rustExported,
    c: cCppExported,
    cpp: cCppExported,
    cuda: cCppExported,
    objc: (node) => (!node || OBJC_PUBLIC.has(node.type) ? true : cCppExported(node)),
    c_sharp: cSharpExported,
    scala: (node) => !node?.namedChildren?.some((c) =>
        c.type === "modifiers" && c.namedChildren?.some((m) => m.type === "access_modifier" && m.text.trim().startsWith("private"))),
    dart: (_node, name) => !String(name ?? "").startsWith("_"),
    zig: zigExported,
    elixir: (node) => !node || !ELIXIR_PRIVATE.has(node.childForFieldName?.("target")?.text),
    ruby: (node, _n, extra) => !(node?.type === "method" && extra && (
        extra.privateRanges?.some((r) => node.startIndex >= r.start && node.startIndex <= r.end)
        || extra.privateNames?.has(node.childForFieldName?.("name")?.text)
    )),
    solidity: (node) => !/^(private|internal)$/i.test(modText(node, false, "visibility") ?? ""),
    gleam: (node) => Boolean(node?.namedChildren?.some((c) => c.type === "visibility_modifier" && /\bpub\b/.test(c.text))),
};

const ALL_RULES = {
    ...GENERIC_RULES,
    python: (_node, name) => !name.startsWith("_"),
    go: (_node, name) => {
        const ch = name.slice(name.lastIndexOf(".") + 1)[0] ?? "";
        return ch !== ch.toLowerCase() && ch === ch.toUpperCase();
    },
    r: rExported,
    java: javaExported,
    kotlin: (node) => (modText(node, true) ?? "public") === "public",
    swift: (node) => !/^(private|fileprivate)$/.test(modText(node, true) ?? ""),
    php: (node) => (modText(node, false) ?? "public") === "public",
};

const KNOWN_LANGS = new Set(["typescript", "tsx", "javascript", "jsx", ...Object.keys(ALL_RULES)]);

/** Dispatch symbol visibility rules for generic breadth languages. */
export const genericExported = (langName, node, name, extra = null) =>
    GENERIC_RULES[langName] ? GENERIC_RULES[langName](node, name, extra) : true;

/** Dispatch symbol visibility rules for `ctx.lang` (or a language name string). */
export function isNodeExported(node, name, ctx) {
    if (ctx === undefined && (typeof name === "object" || KNOWN_LANGS.has(name))) {
        ctx = name;
        name = node?.childForFieldName?.("name")?.text ?? "";
    }
    const lang = typeof ctx === "string" ? ctx : ctx?.lang;
    const rule = ALL_RULES[lang];
    return rule ? rule(node, typeof name === "string" ? name : "", typeof ctx === "object" && ctx ? ctx : null) : tsExported(node);
}
