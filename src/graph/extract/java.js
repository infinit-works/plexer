/**
 * Java depth-tier extraction module.
 */
import { clean } from "./core.js";
import { contentHash, searchBody } from "../../util/id.js";
import * as H from "./lang-helpers.js";

const JAVA_KINDS = {
    class_declaration: "class", interface_declaration: "interface", enum_declaration: "enum",
    record_declaration: "struct", annotation_type_declaration: "interface",
    annotation_type_element_declaration: "method", method_declaration: "method", constructor_declaration: "method",
};
const JAVA_TYPE_KINDS = new Set(["class", "interface", "enum", "struct"]);
const JAVA_MEMBER_CFG = {
    leaf: (n) => (n.type === "identifier" ? n.text : n.type === "this" || n.type === "super" ? n.type : undefined),
    memberType: "field_access",
    objField: "object",
    propField: "field",
};

function javaTypeName(node, strictScoped = false) {
    if (!node) return null;
    if (node.type === "generic_type") return javaTypeName(node.namedChildren[0], strictScoped);
    if (node.type === "scoped_type_identifier") {
        if (!strictScoped) return node.text;
        const parts = node.text.split(".");
        return parts.length === 2 && /^[A-Z]/.test(parts[0]) && /^[A-Z]/.test(parts[1]) ? node.text : null;
    }
    return node.type === "type_identifier" ? node.text : null;
}

const javaTypeArgsFromNode = (typeNode) => (
    typeNode?.type === "generic_type"
        ? (H.findChild(typeNode, "type_arguments")?.namedChildren ?? []).map((a) => javaTypeName(a)).filter(Boolean)
        : []
);

function collectJavaExtras(root, ctx) {
    return H.collectScopedExtras(root, {}, {
        defName: (n) => (JAVA_KINDS[n.type] ? (n.childForFieldName("name")?.text ?? null) : null),
        isClass: (n) => JAVA_TYPE_KINDS.has(JAVA_KINDS[n.type]),
        onNode: (node, scopePath, enclosingClass, state) => {
            if (node.type === "local_variable_declaration" || node.type === "field_declaration") {
                const isField = node.type === "field_declaration";
                const args = javaTypeArgsFromNode(node.childForFieldName("type"));
                for (const d of node.namedChildren) {
                    if (d.type !== "variable_declarator") continue;
                    const vname = d.childForFieldName("name")?.text;
                    const val = d.childForFieldName("value");
                    const effArgs = args.length > 0 ? args : (val?.type === "object_creation_expression" ? javaTypeArgsFromNode(val.childForFieldName("type")) : []);
                    H.setTypeArgs(state.varTypeArgs, scopePath, vname, effArgs, isField ? enclosingClass : null, ["this", "self"]);
                    if (vname && val?.type === "method_invocation") H.recordRecvChain(val, scopePath, vname, enclosingClass, ctx, state, javaSpec);
                }
            }
            else if (node.type === "formal_parameter") {
                H.setTypeArgs(state.varTypeArgs, scopePath, node.childForFieldName("name")?.text, javaTypeArgsFromNode(node.childForFieldName("type")));
            }
        },
    });
}

function describeJava(node, ctx) {
    if (ctx.enclosingClass && (node.type === "enum_constant" || (node.type === "variable_declarator" && node.parent?.type === "field_declaration"))) {
        const name = node.childForFieldName("name")?.text;
        const hashNode = node.type === "variable_declarator" ? node.parent : node;
        return name ? { name, kind: "field", headerEnd: hashNode.endIndex, hashNode, owner: ctx.enclosingClass } : null;
    }
    const mapped = ctx.kinds[node.type];
    const name = mapped ? node.childForFieldName("name")?.text : null;
    if (!name) return null;
    const desc = { name, kind: mapped, headerEnd: H.bodyStartOrEnd(node), hashNode: node };
    if (node.type === "method_declaration" || node.type === "constructor_declaration") {
        const params = node.childForFieldName("parameters");
        if (params) {
            const declared = params.namedChildren.filter((c) => c.type === "formal_parameter" || c.type === "spread_parameter");
            desc.arity = declared.length;
            if (declared.some((c) => c.type === "spread_parameter")) desc.variadic = true;
        }
    }
    return desc;
}

function javaHeritageEdges(node, classId, ctx) {
    const edges = [];
    const typeParams = new Set();
    H.walkAst(node.childForFieldName("type_parameters"), (n) => {
        if (n.type === "type_identifier") typeParams.add(n.text);
    });
    for (const child of node.namedChildren) {
        const relation = child.type === "superclass" ? "extends" : (child.type === "super_interfaces" || child.type === "extends_interfaces") ? "implements" : null;
        if (!relation) continue;
        for (const entry of H.findChild(child, "type_list")?.namedChildren ?? child.namedChildren) {
            const name = javaTypeName(entry);
            if (name && !typeParams.has(name)) H.pushEdge(edges, { source: classId, relation, name, file: ctx.rel }, entry);
        }
    }
    return edges;
}

function javaCalleeName(node, ctx) {
    if (node.type === "object_creation_expression") {
        const name = javaTypeName(node.childForFieldName("type"), true);
        return name ? { name, viaMember: false, kinds: ["class", "struct", "interface"], siteNode: node } : null;
    }
    if (node.type === "method_reference") {
        const m = H.findLastChild(node, "identifier");
        const r = node.namedChildren[0];
        const recv = r && r.type !== "super"
            ? (r.type === "this" ? "this" : r.type === "type_identifier" || r.type === "identifier" ? r.text : undefined)
            : "super";
        return m ? { name: m.text, viaMember: Boolean(recv), ...(recv ? { receiver: recv } : {}), siteNode: m } : null;
    }
    if (node.type === "explicit_constructor_invocation") {
        const has = (kw) => node.namedChildren[0]?.type === kw || node.children?.some((c) => c.type === kw);
        if (has("super")) return { name: "constructor", viaMember: true, receiver: "super", isSuper: true, siteNode: node };
        return has("this") ? { name: "constructor", viaMember: true, receiver: "this", siteNode: node } : null;
    }
    const nameNode = node.childForFieldName("name");
    if (!nameNode) return null;
    const obj = node.childForFieldName("object");
    if (!obj) return { name: nameNode.text, viaMember: true, receiver: "this", siteNode: nameNode };
    return H.memberCallee(nameNode, obj, H.memberChain(obj, JAVA_MEMBER_CFG), ctx, javaSpec, true);
}

export const javaSpec = H.buildSpec({
    kinds: JAVA_KINDS,
    callTypes: ["method_invocation", "object_creation_expression", "method_reference", "explicit_constructor_invocation"],
    typeKinds: JAVA_TYPE_KINDS,
    importTypes: "import_declaration",
    importSpec: (node) => H.childText(node, "scoped_identifier", "identifier"),
    memberCfg: JAVA_MEMBER_CFG,
    typeParamOpts: { field: "type_parameters", paramType: "type_parameter", idType: "type_identifier" },
    describe: describeJava,
    collectImportedSymbols: (root) => H.collectImports(root, "import_declaration", (node, out) => {
        const id = H.childText(node, "scoped_identifier", "identifier");
        if (id && !node.children?.some((c) => c.type === "asterisk" || c.type === "*")) {
            const name = id.split(".").pop();
            if (name) out.set(name, { name, specifier: id });
        }
    }),
    collectFileExtras: collectJavaExtras,
    extractHeritage: javaHeritageEdges,
    extractDefEdges: (node, sourceId, ctx) => {
        const edges = [];
        for (const child of H.findChild(node, "modifiers")?.namedChildren ?? []) {
            if (child.type !== "marker_annotation" && child.type !== "annotation") continue;
            const n = child.childForFieldName("name");
            if (n && (n.type === "identifier" || n.type === "scoped_identifier"))
                H.pushEdge(edges, { source: sourceId, relation: "references", name: n.text, file: ctx.rel }, child);
        }
        return edges;
    },
    resolveStaticReceiver: (receiver) => (/^[A-Z][\w$]*$/.test(receiver) ? receiver : undefined),
    handleCustomWalk: (node, ctx, out, edges, minted) => {
        const body = node.type === "object_creation_expression" ? H.findChild(node, "class_body") : null;
        if (!body) return false;
        const nodeText = node.text;
        const id = H.pushSyntheticNode(out, edges, minted, ctx, {
            name: "{anonymous}", kind: "class", node, signature: clean(ctx.source.slice(node.startIndex, body.startIndex)),
            exported: false, bodyHash: contentHash(nodeText), bodyText: searchBody(nodeText),
        });
        const superName = javaTypeName(node.childForFieldName("type"), true);
        if (superName) H.pushEdge(edges, { source: id, relation: "implements", name: superName, file: ctx.rel }, node);
        const anonCtx = { ...ctx, scope: [...ctx.scope, "{anonymous}"], enclosingKind: "class", parentId: id, enclosingClass: "{anonymous}" };
        for (const child of node.namedChildren) ctx.walkFn(child, child.type === "class_body" ? anonCtx : ctx, out, edges, minted);
        return true;
    },
    calleeName: javaCalleeName,
    unwrapChainExpr: (expr) => {
        const nameNode = expr?.type === "method_invocation" ? expr.childForFieldName("name") : null;
        return nameNode ? { name: nameNode.text, viaMember: true, receiverExpr: expr.childForFieldName("object") ?? null } : null;
    },
    unwrapCtorExpr: (expr) => {
        const typeNode = expr?.type === "object_creation_expression" ? expr.childForFieldName("type") : null;
        const typeName = javaTypeName(typeNode, true);
        return typeName ? { typeName, typeArgs: javaTypeArgsFromNode(typeNode) } : null;
    },
    argCount: (node) => node.childForFieldName("arguments")?.namedChildren.length,
    firstClassSuperName: (node) => javaTypeName(H.findChild(node, "superclass")?.namedChildren[0]),
});
