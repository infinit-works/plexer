/**
 * Kotlin depth-tier extraction module.
 */
import { headerEndBeforeAssignOrBrace } from "./core.js";
import * as H from "./lang-helpers.js";

const KOTLIN_TYPE_KINDS = new Set(["class", "interface", "enum"]);
const KOTLIN_CLASS_NODES = new Set(["class_declaration", "object_declaration", "companion_object"]);
const KOTLIN_USER_TYPE_CFG = {
    wrappers: ["nullable_type", "type_projection"],
    innerTypes: ["user_type", "nullable_type"],
    targetTypes: ["user_type", "simple_user_type"],
    subTarget: "simple_user_type",
};
const kotlinParseType = (node, aliases = null) => H.parseUserType(node, { ...KOTLIN_USER_TYPE_CFG, aliases });

function kotlinDefName(node) {
    if (node.type === "class_declaration" || node.type === "object_declaration" || node.type === "type_alias")
        return H.childText(node, "type_identifier");
    if (node.type === "companion_object") return H.childText(node, "type_identifier") ?? "Companion";
    return node.type === "function_declaration" ? H.childText(node, "simple_identifier") : null;
}

function collectKotlinExtras(root, ctx) {
    const aliases = H.collectImportAliases(ctx.importedSymbols);
    return H.collectScopedExtras(root, {}, {
        defName: kotlinDefName,
        isClass: (n) => KOTLIN_CLASS_NODES.has(n.type),
        onNode: (node, scopePath, enclosingClass, state) => {
            if (node.type === "parameter" || node.type === "class_parameter") {
                const parsed = kotlinParseType(H.findChild(node, "user_type", "nullable_type"), aliases);
                H.setTypeArgs(state.varTypeArgs, scopePath, H.childText(node, "simple_identifier"), parsed?.typeArgs, node.type === "class_parameter" ? enclosingClass : null, ["this", "self"]);
            }
            else if (node.type === "property_declaration") {
                const vd = H.findChild(node, "variable_declaration");
                const vname = H.childText(vd, "simple_identifier");
                if (!vname) return;
                const parsed = kotlinParseType(H.findChild(vd, "user_type", "nullable_type"), aliases);
                const isField = node.parent?.type === "class_body";
                const target = isField ? (enclosingClass ?? scopePath) : scopePath;
                H.setTypeArgs(state.varTypeArgs, target, vname, parsed?.typeArgs, isField ? target : null, ["this", "self"]);
                const initCall = H.findChild(node, "call_expression");
                if (initCall) H.recordRecvChain(initCall, target, vname, enclosingClass, ctx, state, kotlinSpec);
            }
        },
    });
}

function describeKotlin(node, ctx) {
    const t = node.type;
    if (t === "class_declaration") {
        const name = H.childText(node, "type_identifier");
        if (!name) return null;
        const isInterface = node.children.some((c) => c.type === "interface")
            || H.findChild(node, "modifiers")?.namedChildren.some((c) => c.type === "class_modifier" && c.text === "annotation");
        const kind = H.findChild(node, "enum_class_body") ? "enum" : isInterface ? "interface" : "class";
        return { name, kind, headerEnd: H.headerEndBefore(node, "class_body", "enum_class_body"), hashNode: node };
    }
    if (t === "companion_object")
        return { name: H.childText(node, "type_identifier") ?? "Companion", kind: "class", headerEnd: H.headerEndBefore(node, "class_body"), hashNode: node };
    if (t === "object_declaration" || t === "type_alias") {
        const name = H.childText(node, "type_identifier");
        if (!name) return null;
        return t === "object_declaration"
            ? { name, kind: "class", headerEnd: H.headerEndBefore(node, "class_body"), hashNode: node }
            : { name, kind: "type", headerEnd: headerEndBeforeAssignOrBrace(node), hashNode: node };
    }
    if (t === "function_declaration") {
        const name = H.childText(node, "simple_identifier");
        if (!name) return null;
        const headerEnd = H.headerEndBefore(node, "function_body");
        const fnIdx = node.namedChildren.findIndex((c) => c.type === "simple_identifier");
        const recvNode = fnIdx > 0 ? node.namedChildren.slice(0, fnIdx).find((c) => c.type === "user_type" || c.type === "nullable_type") : null;
        const recvType = H.lastChildText(recvNode, "type_identifier") ?? H.lastChildText(H.findChild(recvNode, "user_type"), "type_identifier");
        if (recvType) return { name, idName: `${recvType}.${name}`, owner: recvType, kind: "method", headerEnd, hashNode: node };
        return { name, kind: KOTLIN_TYPE_KINDS.has(ctx.enclosingKind ?? "file") ? "method" : "function", headerEnd, hashNode: node };
    }
    if (t === "secondary_constructor")
        return ctx.enclosingClass ? { name: ctx.enclosingClass, kind: "method", headerEnd: H.headerEndBefore(node, "statements"), hashNode: node } : null;
    if (t === "property_declaration")
        return H.describeProp(H.childText(H.findChild(node, "variable_declaration"), "simple_identifier"), node, ctx, KOTLIN_TYPE_KINDS);
    return null;
}

function kotlinDelegationTarget(spec) {
    const ci = H.findChild(spec, "constructor_invocation");
    const typeNode = H.findLastChild(H.findChild(ci ?? spec, "user_type"), "type_identifier");
    return typeNode ? { typeNode, isCtor: Boolean(ci) } : null;
}

export const kotlinSpec = H.buildSpec({
    kinds: {
        class_declaration: "class", object_declaration: "class", function_declaration: "function",
        secondary_constructor: "method", type_alias: "type", property_declaration: "variable",
    },
    callTypes: ["call_expression"],
    typeKinds: KOTLIN_TYPE_KINDS,
    importTypes: "import_header",
    importSpec: (node) => H.childText(node, "identifier"),
    nav: { unwrapWrappers: false, selfNodeType: "this_expression", selfName: "this", pascalKinds: ["class", "struct", "interface", "function"], useImports: true },
    describe: describeKotlin,
    collectImportedSymbols: (root) => H.collectImports(root, "import_header", (node, out) => {
        const id = H.childText(node, "identifier");
        if (!id || node.children?.some((c) => c.type === "*")) return;
        const orig = id.split(".").pop();
        const alias = H.childText(H.findChild(node, "import_alias"), "type_identifier");
        if (orig) out.set(alias || orig, { name: orig, specifier: id });
    }),
    collectFileExtras: collectKotlinExtras,
    collectNodeExtras: (node, desc) => {
        const extras = H.typeParamExtras(node, desc, KOTLIN_TYPE_KINDS, { containerType: "type_parameters", paramType: "type_parameter", idType: "type_identifier" });
        if (node.type === "class_declaration") {
            const comp = H.findChild(H.findChild(node, "class_body"), "companion_object");
            if (comp) extras.companionName = H.childText(comp, "type_identifier") ?? "Companion";
        }
        return extras;
    },
    extractHeritage: (node, classId, ctx) => {
        const edges = [];
        for (const child of node.namedChildren) {
            if (child.type !== "delegation_specifier") continue;
            const target = kotlinDelegationTarget(child);
            if (target) H.pushEdge(edges, { source: classId, relation: target.isCtor ? "extends" : "implements", name: target.typeNode.text, file: ctx.rel }, target.typeNode);
        }
        return edges;
    },
    extractDefEdges: (node, sourceId, ctx) => {
        const edges = [];
        for (const ann of H.findChild(node, "modifiers")?.namedChildren ?? []) {
            if (ann.type !== "annotation") continue;
            const parsed = kotlinParseType(H.findChild(ann, "user_type") ?? H.findChild(H.findChild(ann, "constructor_invocation"), "user_type"));
            if (!parsed?.typeName) continue;
            const imp = ctx.importedSymbols.get(parsed.typeName);
            H.pushEdge(edges, {
                source: sourceId, relation: "references", name: imp ? imp.name : parsed.typeName,
                ...(imp?.specifier ? { specifier: imp.specifier } : {}), isAnnotation: true, file: ctx.rel,
            }, ann);
        }
        return edges;
    },
    firstClassSuperName: (node) => kotlinDelegationTarget(H.findChild(node, "delegation_specifier"))?.typeNode.text ?? null,
    postWalkDefNode: (node, desc, id, childCtx, out, edges, minted) => {
        if (desc.kind !== "class" && desc.kind !== "struct") return;
        for (const cp of H.findChild(node, "primary_constructor")?.namedChildren ?? []) {
            if (cp.type !== "class_parameter" || !cp.children?.some((k) => k.type === "val" || k.type === "var" || k.text === "val" || k.text === "var")) continue;
            const name = H.childText(cp, "simple_identifier");
            if (name) {
                H.pushSyntheticNode(out, edges, minted, childCtx, {
                    name, kind: "field", node: cp, signature: cp.text.replace(/\s+/g, " ").trim(),
                    exported: true, bodyHash: "", bodyText: cp.text, owner: desc.name, parentId: id,
                });
            }
        }
    },
});
