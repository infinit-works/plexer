/**
 * PHP depth-tier extraction module.
 */
import * as H from "./lang-helpers.js";

const KINDS = {
    function_definition: "function",
    method_declaration: "method",
    class_declaration: "class",
    interface_declaration: "interface",
    trait_declaration: "trait",
    enum_declaration: "enum",
};
const PHP_INCLUDE_TYPES = new Set([
    "include_expression",
    "include_once_expression",
    "require_expression",
    "require_once_expression",
]);

function phpImportSpecifier(node) {
    if (PHP_INCLUDE_TYPES.has(node.type)) {
        let found = null;
        H.walkAst(node, (cur) => {
            if (found) return false;
            if (cur.type === "string" || cur.type === "encapsed_string") {
                const txt = cur.text.replace(/^['"]|['"]$/g, "").trim();
                if (txt) {
                    found = txt.startsWith("/") ? `.${txt}` : txt;
                    return false;
                }
            }
        });
        return found;
    }
    const q = H.findChild(node, "qualified_name", "name");
    if (!q) return null;
    const itemName = q.text.replace(/^\\/, "");
    const parent =
        node.parent?.type === "namespace_use_group" && node.parent.parent?.type === "namespace_use_declaration"
            ? node.parent.parent
            : null;
    const prefix = parent ? (H.childText(parent, "namespace_name")?.replace(/^\\|\\$/g, "") ?? "") : "";
    return prefix ? `${prefix}\\${itemName}` : itemName;
}

/** `$find = function () { … }` has the name of its variable. */
function closureName(node) {
    const { parent } = node,
        left =
            parent.type === "assignment_expression" && parent.childForFieldName("right") === node
                ? parent.childForFieldName("left")
                : null;
    return left?.type === "variable_name" ? left.text.slice(1) : "{closure}";
}

function describePhp(node, ctx) {
    if (node.type === "anonymous_function" || node.type === "arrow_function")
        return { name: closureName(node), kind: "function", headerEnd: H.bodyStartOrEnd(node), hashNode: node };
    if (node.type === "anonymous_class")
        return { name: "{anonymous}", kind: "class", headerEnd: H.bodyStartOrEnd(node), hashNode: node };
    const mapped = KINDS[node.type];
    const name = mapped ? node.childForFieldName("name")?.text : null;
    return name ? { name, kind: mapped, headerEnd: H.bodyStartOrEnd(node), hashNode: node } : null;
}

export const phpSpec = H.buildSpec({
    typeKinds: ["class", "interface", "trait", "enum"],
    importTypes: ["namespace_use_clause", ...PHP_INCLUDE_TYPES],
    importSpec: phpImportSpecifier,
    describe: describePhp,
});
