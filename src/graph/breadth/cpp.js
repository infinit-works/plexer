/** The files that a C or C++ file includes, and what its functions belong to. */
import { walkBreadth } from "./shared.js";

const COMMENT = /\/\*[^]*?\*\/|\/\/.*/g;
const CPP_ONLY = /^\s*(?:(?:inline\s+)?namespace\b|template\s*<|(?:enum\s+)?class\s+\w[^;=()]*[{:;]|(?:public|private|protected)\s*:|using\s+\w)|\bstd::|\w::~?\w|\boperator\s*\W|\)\s*const\b|\b(?:virtual|constexpr|nullptr|noexcept)\b/m;

/** Whether a header is C++, although its name does not say so. */
export const isCppHeader = (path, source) => path.toLowerCase().endsWith(".h") && CPP_ONLY.test(source.replace(COMMENT, ""));

export function extractIncludes(root, rel, rawEdges) {
    const seen = new Set();
    walkBreadth(root, (n) => {
        if (n.type !== "preproc_include") return;
        const raw = (n.childForFieldName?.("path")?.text ?? "").trim();
        const isAngle = raw.startsWith("<") && raw.endsWith(">"), isQuote = raw.startsWith('"') && raw.endsWith('"');
        if (!isAngle && !isQuote) return;
        const spec = raw.slice(1, -1).trim(), key = `${isAngle ? "a" : "q"}:${spec}`;
        if (!spec || seen.has(key)) return;
        seen.add(key);
        rawEdges.push({ source: rel, relation: "imports", specifier: spec, ...(isAngle ? { angleInclude: true, optionalSubmodule: true } : {}), file: rel, line: n.startPosition.row + 1 });
    });
}

/** `FIELD(first, 0);` in a class calls a macro. It looks like a constructor, but that has the name of the class. */
export function isMacroMember(node) {
    const name = node.childForFieldName("declarator")?.childForFieldName("declarator"), around = node.parent;
    if (node.type !== "declaration" || around.type !== "field_declaration_list" || node.childForFieldName("type") || name?.type !== "identifier") return false;
    return name.text !== around.parent.childForFieldName("name")?.text.replace(/<[^]*/, "").trim();
}

/** Whether a function has its body here ("def") or not ("proto", "abstract"), or null for what is no function. */
export function classifyCCppFnNode(node) {
    if (node?.type === "preproc_function_def") return "def";
    for (let cur = node; cur; cur = cur.parent) {
        if (cur.type === "function_definition") return "def";
        if (cur.type === "compound_statement" || cur.type === "parameter_declaration" || cur.type === "type_definition") return null;
        // In a function, `Wheel spare(size);` declares a variable. `virtual void stop() = 0;` has no other definition.
        if (cur.type === "declaration") return cur.parent.type === "compound_statement" || isMacroMember(cur) ? null : "proto";
        if (cur.type === "field_declaration") return cur.childForFieldName("default_value") ? "abstract" : "proto";
    }
    return null;
}

/** `typedef struct store store;` declares a name for a struct that has its body elsewhere. */
export function isForwardTypedef(node) {
    const type = node.childForFieldName("type");
    return /_specifier$/.test(type?.type) && !type.childForFieldName("body") && type.childForFieldName("name")?.text === node.childForFieldName("declarator")?.text;
}

/** The class in front of the name, as in `int core::Wheel::weight() const`, or else the class around it. */
export function cppEnclosingOwner(node, whole) {
    let name = node;
    while (name && name.type !== "qualified_identifier") name = name.childForFieldName("declarator");
    while (name?.childForFieldName("name")?.type === "qualified_identifier") name = name.childForFieldName("name");
    const owner = name?.childForFieldName("scope")?.text.replace(/<[^]*/, "").trim();
    if (owner) return owner;
    for (let around = whole.parent; around && around.type !== "function_definition" && around.type !== "lambda_expression"; around = around.parent) {
        if (around.type === "class_specifier" || around.type === "struct_specifier") return around.childForFieldName("name")?.text ?? null;
    }
    return null;
}
