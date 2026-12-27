/** The files that a C or C++ file includes, and what its functions belong to. */
import { walkAst } from "../extract/lang-helpers.js";
import { field } from "../types/nodes.js";

const COMMENT = /\/\*[^]*?\*\/|\/\/.*/g;
const CPP_ONLY =
    /^\s*(?:(?:inline\s+)?namespace\b|template\s*<|(?:enum\s+)?class\s+\w[^;=()]*[{:;]|(?:public|private|protected)\s*:|using\s+\w)|\bstd::|\w::~?\w|\boperator\s*\W|\)\s*const\b|\b(?:virtual|constexpr|nullptr|noexcept)\b/m;

/** Whether a header is C++, although its name does not say so. */
export const isCppHeader = (path, source) =>
    path.toLowerCase().endsWith(".h") && CPP_ONLY.test(source.replace(COMMENT, ""));

export function extractIncludes(root, rel, edges) {
    const seen = new Set();
    walkAst(root, (node) => {
        const path = node.type === "preproc_include" ? field(node, "path")?.text : null;
        if (seen.has(path) || !/^<.+>$|^".+"$/.test(path)) return;
        seen.add(path);
        edges.push({
            source: rel,
            relation: "imports",
            specifier: path.slice(1, -1).trim(),
            ...(path[0] === "<" ? { optionalSubmodule: true } : {}),
            file: rel,
            line: node.startPosition.row + 1,
        });
    });
}

/** `FIELD(first, 0);` in a class calls a macro. It looks like a constructor, but that has the name of the class. */
export function isMacroMember(node) {
    const name = node.childForFieldName("declarator")?.childForFieldName("declarator"),
        around = node.parent;
    if (
        node.type !== "declaration" ||
        around.type !== "field_declaration_list" ||
        node.childForFieldName("type") ||
        name?.type !== "identifier"
    )
        return false;
    return name.text !== lastPart(field(around.parent, "name"))?.text.replace(/<[^]*/, "").trim();
}

/** `Impl` in `Window::Impl`. */
function lastPart(name) {
    while (name?.type === "qualified_identifier") name = field(name, "name");
    return name;
}

/** Whether a function has its body here ("def") or not ("proto", "abstract"), or null for what is no function. */
export function classifyCCppFnNode(node) {
    if (node?.type === "preproc_function_def") return "def";
    for (let cur = node; cur; cur = cur.parent) {
        if (cur.type === "function_definition") return "def";
        if (cur.type === "compound_statement" || cur.type === "parameter_declaration" || cur.type === "type_definition")
            return null;
        // In a function, `Wheel spare(size);` declares a variable. `virtual void stop() = 0;` has no other definition.
        if (cur.type === "declaration")
            return cur.parent.type === "compound_statement" || isMacroMember(cur) ? null : "proto";
        if (cur.type === "field_declaration") return field(cur, "default_value") ? "abstract" : "proto";
    }
    return null;
}

/** `typedef struct store store;` declares a name for a struct that has its body elsewhere. */
export function isForwardTypedef(node) {
    const type = field(node, "type");
    return (
        /_specifier$/.test(type?.type) &&
        !field(type, "body") &&
        field(type, "name")?.text === field(node, "declarator")?.text
    );
}

/** The class in front of the name, as in `int core::Wheel::weight() const`, or else the class around it. */
export function cppEnclosingOwner(node, whole) {
    let name = node;
    while (name && name.type !== "qualified_identifier") name = field(name, "declarator");
    while (name?.childForFieldName("name")?.type === "qualified_identifier") name = field(name, "name");
    const owner = name?.childForFieldName("scope")?.text.replace(/<[^]*/, "").trim();
    if (owner) return owner;
    for (
        let around = whole.parent;
        around && around.type !== "function_definition" && around.type !== "lambda_expression";
        around = around.parent
    ) {
        if (around.type === "class_specifier" || around.type === "struct_specifier")
            return lastPart(field(around, "name"))?.text ?? null;
    }
    return null;
}
