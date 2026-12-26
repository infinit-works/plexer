/**
 * Go depth-tier extraction module.
 */
import { contentHash } from "../../util/id.js";
import { emitExtractedDefNode } from "./core.js";
import * as H from "./lang-helpers.js";

const goImportSpecifier = (node) =>
    (node.childForFieldName("path") ?? node.namedChildren.at(-1))?.text.replace(/^["`]|["`]$/g, "") ?? null;

function collectGoImportedPackages(root) {
    return H.collectImports(root, "import_spec", (node, out) => {
        const specifier = goImportSpecifier(node);
        if (!specifier) return;
        const aliasNode = node.childForFieldName("name") ?? H.findChild(node, "package_identifier", "blank_identifier", "dot");
        const rawLocal = aliasNode ? aliasNode.text : specifier.split("/").pop()?.replace(/^v\d+$/, "") || specifier.split("/").slice(-2, -1)[0];
        if (rawLocal && rawLocal !== "_" && rawLocal !== ".") out.set(rawLocal, { specifier, isNamespace: true });
    });
}

/** `Store` in `func (s *Store[T]) Get()`. */
function receiverType(node) {
    let type = H.findChild(node.childForFieldName("receiver"), "parameter_declaration")?.childForFieldName("type");
    while (type && type.type !== "type_identifier") type = type.type === "generic_type" ? type.childForFieldName("type") : type.namedChildren.at(-1);
    return type?.text ?? null;
}

function describeGo(node, ctx) {
    const t = node.type;
    if (t === "function_declaration" || t === "method_declaration") {
        const name = node.childForFieldName("name")?.text;
        if (!name) return null;
        const headerEnd = H.bodyStartOrEnd(node);
        if (t === "function_declaration") return { name, kind: "function", headerEnd, hashNode: node };
        const recv = receiverType(node);
        return { name, idName: recv ? `${recv}.${name}` : name, ...(recv ? { owner: recv } : {}), kind: "method", headerEnd, hashNode: node };
    }
    if (t === "type_spec" || t === "type_alias") {
        const name = node.childForFieldName("name")?.text;
        const type = name ? node.childForFieldName("type") : null;
        if (!name) return null;
        const kind = type?.type === "struct_type" ? "struct" : type?.type === "interface_type" ? "interface" : "type";
        return { name, kind, headerEnd: type && kind !== "type" ? type.startIndex : node.endIndex, hashNode: node };
    }
    if (t === "method_elem") {
        const name = H.childText(node, "field_identifier");
        return name ? { name, kind: "method", headerEnd: node.endIndex, hashNode: node } : null;
    }
    if (t === "field_declaration" && ctx.enclosingKind === "struct") {
        const name = node.childForFieldName("name")?.text;
        return name ? { name, kind: "field", headerEnd: node.endIndex, hashNode: node, owner: ctx.enclosingClass } : null;
    }
    if ((t === "const_spec" || t === "var_spec") && ctx.enclosingKind === null) {
        const name = node.childForFieldName("name")?.text;
        return name && name !== "_" ? { name, kind: t === "const_spec" ? "constant" : "variable", headerEnd: node.endIndex, hashNode: node } : null;
    }
    return null;
}

export const goSpec = H.buildSpec({
    typeKinds: ["struct", "interface", "type"],
    importTypes: "import_spec",
    importSpec: goImportSpecifier,
    describe: describeGo,
    collectImportedSymbols: collectGoImportedPackages,
    handleCustomWalk: (node, ctx, out, edges, minted) => {
        const t = node.type;
        const isStructField = t === "field_declaration" && ctx.enclosingKind === "struct";
        const isPkgVar = (t === "const_spec" || t === "var_spec") && ctx.enclosingKind === null;
        if (!isStructField && !isPkgVar) return false;
        const names = node.childrenForFieldName("name").filter((n) => n?.text && n.text !== "_");
        if (names.length <= 1) return false;
        const kind = isStructField ? "field" : (t === "const_spec" ? "constant" : "variable");
        emitExtractedDefNode(node, {
            name: names[0].text, kind, headerEnd: node.endIndex, hashNode: node,
            ...(isStructField ? { owner: ctx.enclosingClass } : {}),
        }, ctx, out, edges, minted, goSpec);
        const raw = node.text;
        const bh = contentHash(raw);
        for (let i = 1; i < names.length; i++) {
            H.pushSyntheticNode(out, edges, minted, ctx, {
                name: names[i].text, nameNode: names[i], kind, node, signature: raw.replace(/\s+/g, " ").trim(),
                exported: /^\p{Lu}/u.test(names[i].text), bodyHash: bh,
                ...(isStructField ? { owner: ctx.enclosingClass } : {}),
            });
        }
        return true;
    },
});
