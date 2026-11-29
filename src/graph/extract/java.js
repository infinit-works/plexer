/**
 * Java depth-tier extraction module.
 */
import { buildRecvChainFromExpr, clean, withSite } from "./core.js";
import { contentHash, mintId, searchBody } from "../../util/id.js";

const JAVA_KINDS = {
    class_declaration: "class",
    interface_declaration: "interface",
    enum_declaration: "enum",
    record_declaration: "struct",
    annotation_type_declaration: "interface",
    annotation_type_element_declaration: "method",
    method_declaration: "method",
    constructor_declaration: "method",
};

const JAVA_CALL_TYPES = new Set([
    "method_invocation",
    "object_creation_expression",
    "method_reference",
    "explicit_constructor_invocation",
]);

const JAVA_TYPE_KINDS = new Set(["class", "interface", "enum", "struct"]);

function collectJavaImportedSymbols(root) {
    const out = new Map();
    const visitJavaNode = (node) => {
        if (node.type === "import_declaration") {
            const id = node.namedChildren.find((c) => c.type === "scoped_identifier" || c.type === "identifier")?.text;
            const hasStar = node.children?.some((c) => c.type === "asterisk" || c.type === "*");
            if (id && !hasStar) {
                const name = id.split(".").pop();
                if (name)
                    out.set(name, { name, specifier: id });
            }
            return;
        }
        for (const child of node.namedChildren)
            visitJavaNode(child);
    };
    visitJavaNode(root);
    return out;
}

function javaSupertypeName(node) {
    if (!node)
        return null;
    if (node.type === "generic_type")
        return javaSupertypeName(node.namedChildren[0]);
    if (node.type === "scoped_type_identifier")
        return node.text;
    return node.type === "type_identifier" ? node.text : null;
}

function javaTypeArgsFromNode(typeNode) {
    if (!typeNode || typeNode.type !== "generic_type")
        return [];
    const argsNode = typeNode.namedChildren.find((c) => c.type === "type_arguments");
    const out = [];
    for (const arg of argsNode?.namedChildren ?? []) {
        const name = javaSupertypeName(arg);
        if (name)
            out.push(name);
    }
    return out;
}

function recordJavaVarDeclaratorExtras(node, scopePath, enclosingClass, ctx, varTypeArgs, varRecvChains) {
    const isField = node.type === "field_declaration";
    const args = javaTypeArgsFromNode(node.childForFieldName("type"));
    for (const d of node.namedChildren) {
        if (d.type !== "variable_declarator")
            continue;
        const vname = d.childForFieldName("name")?.text;
        const val = d.childForFieldName("value");
        const valArgs = val?.type === "object_creation_expression" ? javaTypeArgsFromNode(val.childForFieldName("type")) : [];
        const effectiveArgs = args.length > 0 ? args : valArgs;
        if (vname && effectiveArgs.length > 0) {
            varTypeArgs.set(`${scopePath}|${vname}`, effectiveArgs);
            if (isField && enclosingClass) {
                varTypeArgs.set(`${enclosingClass}|this.${vname}`, effectiveArgs);
                varTypeArgs.set(`${enclosingClass}|self.${vname}`, effectiveArgs);
            }
        }
        if (vname && val?.type === "method_invocation") {
            const ch = buildRecvChainFromExpr(val, {
                ...ctx,
                scope: scopePath ? scopePath.split(".") : [],
                enclosingClass,
                varTypeArgs,
                varRecvChains,
            }, javaSpec);
            if (ch)
                varRecvChains.set(`${scopePath}|${vname}`, ch);
        }
    }
}

function visitJavaExtrasNode(node, scopePath, enclosingClass, ctx, varTypeArgs, varRecvChains) {
    if (node.type === "local_variable_declaration" || node.type === "field_declaration") {
        recordJavaVarDeclaratorExtras(node, scopePath, enclosingClass, ctx, varTypeArgs, varRecvChains);
    }
    else if (node.type === "formal_parameter") {
        const pname = node.childForFieldName("name")?.text;
        const args = javaTypeArgsFromNode(node.childForFieldName("type"));
        if (pname && args.length > 0)
            varTypeArgs.set(`${scopePath}|${pname}`, args);
    }

    const dn = JAVA_KINDS[node.type] ? (node.childForFieldName("name")?.text ?? null) : null;
    const nextScope = dn ? (scopePath ? `${scopePath}.${dn}` : dn) : scopePath;
    const nextCls = JAVA_TYPE_KINDS.has(JAVA_KINDS[node.type]) ? (dn ?? enclosingClass) : enclosingClass;
    for (const c of node.namedChildren ?? [])
        visitJavaExtrasNode(c, nextScope, nextCls, ctx, varTypeArgs, varRecvChains);
}

function collectJavaExtras(root, ctx) {
    const varTypeArgs = new Map();
    const varRecvChains = new Map();
    visitJavaExtrasNode(root, "", null, ctx, varTypeArgs, varRecvChains);
    return { varTypeArgs, varRecvChains };
}

function javaCollectNodeExtras(node, desc) {
    if (!JAVA_TYPE_KINDS.has(desc.kind))
        return {};
    const params = node.childForFieldName("type_parameters");
    if (!params)
        return {};
    const typeParams = [];
    for (const tp of params.namedChildren ?? []) {
        if (tp.type === "type_parameter") {
            const id = tp.namedChildren.find((c) => c.type === "type_identifier")?.text;
            if (id)
                typeParams.push(id);
        }
    }
    return typeParams.length > 0 ? { typeParams } : {};
}

function describeJava(node, ctx) {
    if (node.type === "variable_declarator" && node.parent?.type === "field_declaration" && ctx.enclosingClass) {
        const name = node.childForFieldName("name")?.text;
        return name ? { name, kind: "field", headerEnd: node.parent.endIndex, hashNode: node.parent, owner: ctx.enclosingClass } : null;
    }
    if (node.type === "enum_constant" && ctx.enclosingClass) {
        const name = node.childForFieldName("name")?.text;
        return name ? { name, kind: "field", headerEnd: node.endIndex, hashNode: node, owner: ctx.enclosingClass } : null;
    }
    const mapped = ctx.kinds[node.type];
    if (!mapped)
        return null;
    const name = node.childForFieldName("name")?.text;
    if (!name)
        return null;
    const body = node.childForFieldName("body");
    const desc = {
        name,
        kind: mapped,
        headerEnd: body ? body.startIndex : node.endIndex,
        hashNode: node,
    };
    if (node.type === "method_declaration" || node.type === "constructor_declaration") {
        const params = node.childForFieldName("parameters");
        if (params) {
            const declared = params.namedChildren.filter((c) => c.type === "formal_parameter" || c.type === "spread_parameter");
            desc.arity = declared.length;
            if (declared.some((c) => c.type === "spread_parameter"))
                desc.variadic = true;
        }
    }
    return desc;
}

function javaTypeParameterNames(decl) {
    const params = decl.childForFieldName("type_parameters");
    if (!params)
        return new Set();
    const out = new Set();
    const visitTypeParam = (n) => {
        if (n.type === "type_identifier")
            out.add(n.text);
        for (const c of n.namedChildren)
            visitTypeParam(c);
    };
    visitTypeParam(params);
    return out;
}

function javaSupertypeEntries(clause) {
    const list = clause.namedChildren.find((c) => c.type === "type_list");
    return list ? [...list.namedChildren] : [...clause.namedChildren];
}

function javaHeritageEdges(node, classId, ctx) {
    const edges = [];
    const typeParams = javaTypeParameterNames(node);
    for (const child of node.namedChildren) {
        const relation = child.type === "superclass"
            ? "extends"
            : child.type === "super_interfaces" || child.type === "extends_interfaces"
                ? "implements"
                : null;
        if (!relation)
            continue;
        for (const entry of javaSupertypeEntries(child)) {
            const name = javaSupertypeName(entry);
            if (name && !typeParams.has(name))
                edges.push(withSite({ source: classId, relation, name, file: ctx.rel }, entry));
        }
    }
    return edges;
}

function javaAnnotationTypeName(anno) {
    const nameNode = anno.childForFieldName("name");
    if (!nameNode)
        return null;
    if (nameNode.type === "identifier" || nameNode.type === "scoped_identifier")
        return nameNode.text;
    return null;
}

function javaAnnotationReferenceEdges(node, sourceId, ctx) {
    const edges = [];
    const mods = node.namedChildren.find((c) => c.type === "modifiers");
    if (!mods)
        return edges;
    for (const child of mods.namedChildren) {
        if (child.type !== "marker_annotation" && child.type !== "annotation")
            continue;
        const name = javaAnnotationTypeName(child);
        if (name) {
            edges.push(withSite({
                source: sourceId,
                relation: "references",
                name,
                file: ctx.rel,
            }, child));
        }
    }
    return edges;
}

function javaConstructedTypeName(node) {
    if (!node)
        return null;
    if (node.type === "generic_type")
        return javaConstructedTypeName(node.namedChildren[0]);
    if (node.type === "scoped_type_identifier") {
        const parts = node.text.split(".");
        if (parts.length === 2 && /^[A-Z]/.test(parts[0]) && /^[A-Z]/.test(parts[1]))
            return node.text;
        return null;
    }
    return node.type === "type_identifier" ? node.text : null;
}

function javaReceiver(obj, depth = 0) {
    if (!obj || depth > 4)
        return undefined;
    if (obj.type === "identifier")
        return obj.text;
    if (obj.type === "this")
        return "this";
    if (obj.type === "super")
        return "super";
    if (obj.type === "field_access") {
        const inner = javaReceiver(obj.childForFieldName("object"), depth + 1);
        const field = obj.childForFieldName("field");
        if (inner && field)
            return `${inner}.${field.text}`;
    }
    return undefined;
}

function unwrapJavaChainExpr(expr) {
    if (!expr)
        return null;
    if (expr.type === "method_invocation") {
        const nameNode = expr.childForFieldName("name");
        if (!nameNode)
            return null;
        const obj = expr.childForFieldName("object");
        if (!obj)
            return { name: nameNode.text, viaMember: true, receiverExpr: null };
        return { name: nameNode.text, viaMember: true, receiverExpr: obj };
    }
    return null;
}

function unwrapJavaCtorExpr(expr) {
    if (expr?.type !== "object_creation_expression")
        return null;
    const typeNode = expr.childForFieldName("type");
    const typeName = javaConstructedTypeName(typeNode);
    if (!typeName)
        return null;
    return { typeName, typeArgs: javaTypeArgsFromNode(typeNode) };
}

function javaReceiverExprName(expr) {
    return javaReceiver(expr) ?? null;
}

function javaCalleeName(node, ctx) {
    if (node.type === "object_creation_expression") {
        const name = javaConstructedTypeName(node.childForFieldName("type"));
        return name ? { name, viaMember: false, kinds: ["class", "struct", "interface"], siteNode: node } : null;
    }
    if (node.type === "method_reference") {
        const ids = node.namedChildren.filter((c) => c.type === "identifier");
        const m = ids.at(-1);
        const recvNode = node.namedChildren[0];
        const recv = recvNode && recvNode.type !== "super"
            ? (recvNode.type === "this" ? "this" : recvNode.type === "type_identifier" || recvNode.type === "identifier" ? recvNode.text : undefined)
            : "super";
        return m ? { name: m.text, viaMember: Boolean(recv), ...(recv ? { receiver: recv } : {}), siteNode: m } : null;
    }
    if (node.type === "explicit_constructor_invocation") {
        const ctor = node.namedChildren[0]?.type;
        if (ctor === "super" || node.children?.some((c) => c.type === "super"))
            return { name: "constructor", viaMember: true, receiver: "super", isSuper: true, siteNode: node };
        if (ctor === "this" || node.children?.some((c) => c.type === "this"))
            return { name: "constructor", viaMember: true, receiver: "this", siteNode: node };
        return null;
    }
    const nameNode = node.childForFieldName("name");
    if (!nameNode)
        return null;
    const obj = node.childForFieldName("object");
    if (!obj)
        return { name: nameNode.text, viaMember: true, receiver: "this", siteNode: nameNode };
    const receiver = javaReceiver(obj);
    if (receiver) {
        return {
            name: nameNode.text,
            viaMember: true,
            receiver,
            siteNode: nameNode,
            ...(receiver === "super" ? { isSuper: true } : {}),
        };
    }
    const recvChain = buildRecvChainFromExpr(obj, ctx, javaSpec);
    return { name: nameNode.text, viaMember: true, recvChain: recvChain ?? undefined, siteNode: nameNode };
}

function emitJavaAnonymousClass(node, body, ctx, out, edges, minted) {
    const idPart = "{anonymous}";
    const base = `${ctx.rel}#${[...ctx.scope, idPart].join(".")}`;
    const id = mintId(base, minted);
    const nodeText = node.text;
    out.push({
        id,
        name: "{anonymous}",
        kind: "class",
        path: ctx.rel,
        span: `L${node.startPosition.row + 1}-L${node.endPosition.row + 1}`,
        signature: clean(ctx.source.slice(node.startIndex, body.startIndex)),
        exported: false,
        origin: "ast",
        body_hash: contentHash(nodeText),
        body_text: searchBody(nodeText),
        summary_state: "pending",
        summary: null,
        crux: null,
    });
    edges.push(withSite({ source: ctx.parentId, relation: "contains", targetId: id, file: ctx.rel }, node));
    const superName = javaConstructedTypeName(node.childForFieldName("type"));
    if (superName) {
        edges.push(withSite({ source: id, relation: "implements", name: superName, file: ctx.rel }, node));
    }
    const anonCtx = {
        ...ctx,
        scope: [...ctx.scope, idPart],
        enclosingKind: "class",
        parentId: id,
        enclosingClass: "{anonymous}",
    };
    for (const child of node.namedChildren) {
        ctx.walkFn(child, child.type === "class_body" ? anonCtx : ctx, out, edges, minted);
    }
}

export const javaSpec = {
    kinds: JAVA_KINDS,
    callTypes: JAVA_CALL_TYPES,
    isTypeDecl: (kind) => JAVA_TYPE_KINDS.has(kind),
    describe: describeJava,
    collectImportedSymbols: collectJavaImportedSymbols,
    collectFileExtras: collectJavaExtras,
    collectNodeExtras: javaCollectNodeExtras,
    extractHeritage: javaHeritageEdges,
    extractDefEdges: javaAnnotationReferenceEdges,
    resolveStaticReceiver: (receiver) => (/^[A-Z][\w$]*$/.test(receiver) ? receiver : undefined),
    isImport: (node) => node.type === "import_declaration",
    emitImportEdges: (node, ctx, edges) => {
        const spec = node.namedChildren.find((c) => c.type === "scoped_identifier" || c.type === "identifier")?.text ?? null;
        if (spec)
            edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, node));
    },
    handleCustomWalk: (node, ctx, out, edges, minted) => {
        if (node.type === "object_creation_expression") {
            const body = node.namedChildren.find((c) => c.type === "class_body");
            if (body) {
                emitJavaAnonymousClass(node, body, ctx, out, edges, minted);
                return true;
            }
        }
        return false;
    },
    calleeName: javaCalleeName,
    unwrapChainExpr: unwrapJavaChainExpr,
    unwrapCtorExpr: unwrapJavaCtorExpr,
    receiverExprName: javaReceiverExprName,
    argCount: (node) => {
        const args = node.childForFieldName("arguments");
        return args ? args.namedChildren.length : undefined;
    },
    firstClassSuperName: (node) => {
        const sup = node.namedChildren.find((c) => c.type === "superclass");
        const first = sup?.namedChildren[0];
        return first ? javaSupertypeName(first) : null;
    },
};
