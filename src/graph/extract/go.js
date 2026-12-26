/**
 * Go depth-tier extraction module.
 */
import { emitExtractedDefNode } from "./core.js";
import * as H from "./lang-helpers.js";

export const goImportSpecifier = (node) =>
    (node.childForFieldName("path") ?? node.namedChildren.at(-1))?.text.replace(/^["`]|["`]$/g, "") ?? null;

function collectGoImportedPackages(root) {
    return H.collectImports(root, "import_spec", (node, out) => {
        const specifier = goImportSpecifier(node);
        if (!specifier) return;
        const alias = H.childText(node, "package_identifier", "blank_identifier", "dot");
        if (alias !== "_" && alias !== ".") out.set(alias ?? specifier, { specifier, isNamespace: true }); // Only the package itself says its name.
    });
}

/** `Store` in `func (s *Store[T]) Get()`. */
function receiverType(node) {
    let type = H.findChild(node.childForFieldName("receiver"), "parameter_declaration")?.childForFieldName("type");
    while (type && type.type !== "type_identifier") type = type.type === "generic_type" ? type.childForFieldName("type") : type.namedChildren.at(-1);
    return type?.text ?? null;
}

function describeGo(node) {
    const t = node.type, name = t === "method_elem" ? H.childText(node, "field_identifier") : node.childForFieldName("name")?.text;
    if (!name) return null;
    if (t === "function_declaration") return { name, kind: "function", headerEnd: H.bodyStartOrEnd(node), hashNode: node };
    if (t === "method_elem") return { name, kind: "method", headerEnd: node.endIndex, hashNode: node };
    if (t === "method_declaration") {
        const recv = receiverType(node);
        return { name, idName: recv ? `${recv}.${name}` : name, ...(recv ? { owner: recv } : {}), kind: "method", headerEnd: H.bodyStartOrEnd(node), hashNode: node };
    }
    if (t === "type_spec" || t === "type_alias") {
        const type = node.childForFieldName("type"), kind = type?.type === "struct_type" ? "struct" : type?.type === "interface_type" ? "interface" : "type";
        return { name, kind, headerEnd: type && kind !== "type" ? type.startIndex : node.endIndex, hashNode: node };
    }
    return null;
}

export const goSpec = H.buildSpec({
    typeKinds: ["struct", "interface", "type"],
    importTypes: "import_spec",
    importSpec: goImportSpecifier,
    describe: describeGo,
    collectImportedSymbols: collectGoImportedPackages,
    /** A declaration can have several names: `X, Y int`. */
    handleCustomWalk(node, ctx, out, edges, minted) {
        const isField = node.type === "field_declaration" && ctx.enclosingKind === "struct";
        if (!isField && (!/^(?:const|var)_spec$/.test(node.type) || ctx.enclosingKind !== null)) return false;
        const names = node.childrenForFieldName("name").filter(({ text }) => text !== "_"), kind = isField ? "field" : node.type === "const_spec" ? "constant" : "variable";
        for (const name of names) emitExtractedDefNode(node, { name: name.text, nameNode: name, kind, headerEnd: node.endIndex, hashNode: node }, ctx, out, edges, minted, goSpec);
        return names.length > 0;
    },
});
