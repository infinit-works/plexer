/**
 * Swift depth-tier extraction module.
 */
import * as H from "./lang-helpers.js";

const TYPE_KINDS = new Set(["class", "struct", "enum", "interface", "module"]);
const SUGAR = { array_type: "Array", dictionary_type: "Dictionary" };
const KEYWORD_KINDS = { class: "class", actor: "class", struct: "struct", enum: "enum", extension: "module" };

/** The backticks of a name such as `default` in `static let \`default\`` are no part of it. */
const withoutQuotes = (name) => name?.replaceAll("`", "");

function describe(node, ctx) {
    const { type } = node,
        name = node.childForFieldName("name");
    const definition = (name, kind, ...bodies) =>
        name
            ? { name: withoutQuotes(name), kind, headerEnd: H.headerEndBefore(node, ...bodies), hashNode: node }
            : null;
    switch (type) {
        case "class_declaration": {
            const keyword = node.children.find((child) => KEYWORD_KINDS[child.type])?.type;
            return definition(
                keyword === "extension" ? (SUGAR[name?.type] ?? H.lastChildText(name, "type_identifier")) : name?.text,
                KEYWORD_KINDS[keyword] ?? "class",
                "class_body",
                "enum_class_body",
            );
        }
        case "protocol_declaration":
            return definition(name?.text, "interface", "protocol_body");
        case "typealias_declaration":
            return { name: name.text, kind: "type", headerEnd: H.headerEndBeforeAssignOrBrace(node), hashNode: node };
        case "function_declaration":
        case "protocol_function_declaration":
            return definition(
                H.childText(node, "simple_identifier"),
                TYPE_KINDS.has(ctx.enclosingKind) ? "method" : "function",
                "function_body",
            );
        case "init_declaration":
            return definition(ctx.enclosingClass, "method", "function_body");
        case "property_declaration": {
            const nameNode = name?.childForFieldName("bound_identifier");
            // A variable of a block such as `do { … }`.
            if (!ctx.enclosingClass && node.parent.type !== "source_file") return null;
            const described = H.describeProp(withoutQuotes(nameNode?.text), node, ctx, TYPE_KINDS, true);
            return described && { ...described, nameNode };
        }
        default:
            return null;
    }
}

export const swiftSpec = H.buildSpec({
    typeKinds: TYPE_KINDS,
    importTypes: "import_declaration",
    importSpec: (node) => H.childText(node, "identifier"),
    describe,
});
