/**
 * Kotlin depth-tier extraction module.
 */
import { isExported } from "./visibility.js";
import * as H from "./lang-helpers.js";

const KOTLIN_TYPE_KINDS = new Set(["class", "interface", "enum"]);

function describeKotlin(node, ctx) {
    const t = node.type;
    if (t === "class_declaration") {
        const name = H.childText(node, "type_identifier");
        if (!name) return null;
        const isInterface =
            node.children.some((c) => c.type === "interface") ||
            H.findChild(node, "modifiers")?.namedChildren.some(
                (c) => c.type === "class_modifier" && c.text === "annotation",
            );
        const kind = H.findChild(node, "enum_class_body") ? "enum" : isInterface ? "interface" : "class";
        return { name, kind, headerEnd: H.headerEndBefore(node, "class_body", "enum_class_body"), hashNode: node };
    }
    if (t === "companion_object")
        return {
            name: H.childText(node, "type_identifier") ?? "Companion",
            kind: "class",
            headerEnd: H.headerEndBefore(node, "class_body"),
            hashNode: node,
        };
    if (t === "object_declaration" || t === "type_alias") {
        const name = H.childText(node, "type_identifier");
        if (!name) return null;
        return t === "object_declaration"
            ? { name, kind: "class", headerEnd: H.headerEndBefore(node, "class_body"), hashNode: node }
            : { name, kind: "type", headerEnd: H.headerEndBeforeAssignOrBrace(node), hashNode: node };
    }
    if (t === "function_declaration") {
        const name = H.childText(node, "simple_identifier");
        if (!name) return null;
        const headerEnd = H.headerEndBefore(node, "function_body");
        const fnIdx = node.namedChildren.findIndex((c) => c.type === "simple_identifier");
        const recvNode =
            fnIdx > 0
                ? node.namedChildren.slice(0, fnIdx).find((c) => c.type === "user_type" || c.type === "nullable_type")
                : null;
        const recvType =
            H.lastChildText(recvNode, "type_identifier") ??
            H.lastChildText(H.findChild(recvNode, "user_type"), "type_identifier");
        if (recvType)
            return { name, idName: `${recvType}.${name}`, owner: recvType, kind: "method", headerEnd, hashNode: node };
        return {
            name,
            kind: KOTLIN_TYPE_KINDS.has(ctx.enclosingKind ?? "file") ? "method" : "function",
            headerEnd,
            hashNode: node,
        };
    }
    if (t === "secondary_constructor")
        return ctx.enclosingClass
            ? {
                  name: ctx.enclosingClass,
                  kind: "method",
                  headerEnd: H.headerEndBefore(node, "statements"),
                  hashNode: node,
              }
            : null;
    if (t === "property_declaration" && node.parent.type !== "statements") {
        const nameNode = H.findChild(H.findChild(node, "variable_declaration"), "simple_identifier");
        const desc = H.describeProp(nameNode?.text, node, ctx, KOTLIN_TYPE_KINDS);
        return desc && { ...desc, nameNode };
    }
    return null;
}

export const kotlinSpec = H.buildSpec({
    typeKinds: KOTLIN_TYPE_KINDS,
    importTypes: "import_header",
    importSpec: (node) => H.childText(node, "identifier"),
    describe: describeKotlin,
    collectImportedSymbols: (root) =>
        H.collectImports(root, "import_header", (node, out) => {
            const path = H.childText(node, "identifier"),
                name = path?.split(".").at(-1);
            if (!path || H.findChild(node, "wildcard_import")) return;
            out.set(H.childText(H.findChild(node, "import_alias"), "type_identifier") ?? name, {
                name,
                specifier: path,
            });
        }),
    postWalkDefNode: (node, desc, id, childCtx, out, edges, minted) => {
        for (const parameter of H.findChild(node, "primary_constructor")?.namedChildren ?? []) {
            const nameNode = H.findChild(parameter, "simple_identifier"),
                name = nameNode?.text;
            if (!name || !H.findChild(parameter, "binding_pattern_kind")) continue;
            H.pushSyntheticNode(out, edges, minted, childCtx, {
                name,
                nameNode,
                kind: "field",
                node: parameter,
                signature: parameter.text.replace(/\s+/g, " ").trim(),
                exported: isExported("kotlin", parameter, name),
                bodyHash: "",
                owner: desc.name,
                parentId: id,
            });
        }
    },
});
