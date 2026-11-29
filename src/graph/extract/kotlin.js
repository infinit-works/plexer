/**
 * Kotlin depth-tier extraction module.
 */
import { buildRecvChainFromExpr, extractNavigationCalleeName, extractNavigationChain, headerEndBeforeAssignOrBrace, withSite } from "./core.js";

const KOTLIN_KINDS = {
    class_declaration: "class",
    object_declaration: "class",
    function_declaration: "function",
    secondary_constructor: "method",
    type_alias: "type",
    property_declaration: "variable",
};

const KOTLIN_CALL_TYPES = new Set(["call_expression"]);
const KOTLIN_TYPE_KINDS = new Set(["class", "interface", "enum"]);

function childTypeName(node) {
    return node.namedChildren.find((c) => c.type === "type_identifier")?.text ?? null;
}

function childFuncName(node) {
    return node.namedChildren.find((c) => c.type === "simple_identifier")?.text ?? null;
}

function childHeadEnd(node, ...types) {
    const body = node.namedChildren.find((c) => types.includes(c.type));
    return body ? body.startIndex : node.endIndex;
}

function collectKotlinImportedSymbols(root) {
    const out = new Map();
    const visitKotlinNode = (node) => {
        if (node.type === "import_header") {
            const id = node.namedChildren.find((c) => c.type === "identifier")?.text;
            const hasStar = node.children?.some((c) => c.type === "*");
            const alias = node.namedChildren.find((c) => c.type === "import_alias")
                ?.namedChildren.find((c) => c.type === "type_identifier")?.text;
            if (id && !hasStar) {
                const orig = id.split(".").pop();
                if (orig)
                    out.set(alias || orig, { name: orig, specifier: id });
            }
            return;
        }
        for (const child of node.namedChildren)
            visitKotlinNode(child);
    };
    visitKotlinNode(root);
    return out;
}

function kotlinTypeNameAndArgs(typeNode, aliases) {
    if (!typeNode)
        return null;
    if (typeNode.type === "nullable_type") {
        const inner = typeNode.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type");
        return kotlinTypeNameAndArgs(inner, aliases);
    }
    if (typeNode.type === "type_projection") {
        const inner = typeNode.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type");
        return kotlinTypeNameAndArgs(inner, aliases);
    }
    if (typeNode.type !== "user_type" && typeNode.type !== "simple_user_type")
        return null;
    const target = typeNode.namedChildren.filter((c) => c.type === "simple_user_type").at(-1) ?? typeNode;
    const raw = target.namedChildren.findLast((c) => c.type === "type_identifier")?.text ?? null;
    if (!raw)
        return null;
    const typeName = aliases?.get(raw) ?? raw;
    const argsNode = target.namedChildren.find((c) => c.type === "type_arguments");
    const typeArgs = [];
    for (const arg of argsNode?.namedChildren ?? []) {
        const parsed = kotlinTypeNameAndArgs(arg, aliases);
        if (parsed?.typeName)
            typeArgs.push(parsed.typeName);
    }
    return { typeName, typeArgs };
}

function kotlinDefName(node) {
    if (node.type === "class_declaration" || node.type === "object_declaration" || node.type === "type_alias")
        return childTypeName(node);
    if (node.type === "companion_object")
        return childTypeName(node) ?? "Companion";
    if (node.type === "function_declaration")
        return childFuncName(node);
    return null;
}

function recordKotlinParamExtras(node, scopePath, enclosingClass, aliases, varTypeArgs) {
    const pname = node.namedChildren.find((c) => c.type === "simple_identifier")?.text;
    const parsed = kotlinTypeNameAndArgs(node.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type"), aliases);
    if (!pname || !parsed?.typeArgs?.length)
        return;
    varTypeArgs.set(`${scopePath}|${pname}`, parsed.typeArgs);
    if (node.type === "class_parameter" && enclosingClass) {
        varTypeArgs.set(`${enclosingClass}|this.${pname}`, parsed.typeArgs);
        varTypeArgs.set(`${enclosingClass}|self.${pname}`, parsed.typeArgs);
    }
}

function recordKotlinPropExtras(node, scopePath, enclosingClass, ctx, state) {
    const vd = node.namedChildren.find((c) => c.type === "variable_declaration");
    const vname = vd?.namedChildren.find((c) => c.type === "simple_identifier")?.text;
    if (!vname)
        return;
    const parsed = kotlinTypeNameAndArgs(vd?.namedChildren.find((c) => c.type === "user_type" || c.type === "nullable_type"), state.aliases);
    const initCall = node.namedChildren.find((c) => c.type === "call_expression");
    const isField = node.parent?.type === "class_body";
    const target = isField ? (enclosingClass ?? scopePath) : scopePath;
    if (parsed?.typeArgs?.length) {
        state.varTypeArgs.set(`${target}|${vname}`, parsed.typeArgs);
        if (isField) {
            state.varTypeArgs.set(`${target}|this.${vname}`, parsed.typeArgs);
            state.varTypeArgs.set(`${target}|self.${vname}`, parsed.typeArgs);
        }
    }
    if (!initCall)
        return;
    const ch = buildRecvChainFromExpr(initCall, {
        ...ctx,
        scope: target ? target.split(".") : [],
        enclosingClass,
        varTypeArgs: state.varTypeArgs,
        varRecvChains: state.varRecvChains,
    }, kotlinSpec);
    if (ch)
        state.varRecvChains.set(`${target}|${vname}`, ch);
}

const KOTLIN_CLASS_NODE_TYPES = new Set(["class_declaration", "object_declaration", "companion_object"]);

function visitKotlinExtrasNode(node, scopePath, enclosingClass, ctx, state) {
    if (node.type === "parameter" || node.type === "class_parameter")
        recordKotlinParamExtras(node, scopePath, enclosingClass, state.aliases, state.varTypeArgs);
    else if (node.type === "property_declaration")
        recordKotlinPropExtras(node, scopePath, enclosingClass, ctx, state);

    const dn = kotlinDefName(node);
    const nextScope = dn ? (scopePath ? `${scopePath}.${dn}` : dn) : scopePath;
    const nextCls = KOTLIN_CLASS_NODE_TYPES.has(node.type) ? (dn ?? enclosingClass) : enclosingClass;
    for (const c of node.namedChildren ?? [])
        visitKotlinExtrasNode(c, nextScope, nextCls, ctx, state);
}

function collectKotlinExtras(root, ctx) {
    const aliases = new Map();
    for (const [local, imp] of ctx.importedSymbols) {
        if (imp.name && local !== imp.name)
            aliases.set(local, imp.name);
    }
    const state = { varTypeArgs: new Map(), varRecvChains: new Map(), aliases };
    visitKotlinExtrasNode(root, "", null, ctx, state);
    return { varTypeArgs: state.varTypeArgs, varRecvChains: state.varRecvChains };
}

function kotlinCollectNodeExtras(node, desc) {
    if (!KOTLIN_TYPE_KINDS.has(desc.kind))
        return {};
    const extras = {};
    const tp = node.namedChildren.find((c) => c.type === "type_parameters");
    if (tp) {
        const typeParams = [];
        for (const p of tp.namedChildren ?? []) {
            if (p.type === "type_parameter") {
                const tn = p.namedChildren.find((c) => c.type === "type_identifier")?.text;
                if (tn)
                    typeParams.push(tn);
            }
        }
        if (typeParams.length > 0)
            extras.typeParams = typeParams;
    }
    if (node.type === "class_declaration") {
        const body = node.namedChildren.find((c) => c.type === "class_body");
        const comp = body?.namedChildren.find((c) => c.type === "companion_object");
        if (comp) {
            extras.companionName = childTypeName(comp) ?? "Companion";
        }
    }
    return extras;
}

function describeKotlinClass(node) {
    const name = childTypeName(node);
    if (!name)
        return null;
    let kind = "class";
    if (node.namedChildren.some((c) => c.type === "enum_class_body"))
        kind = "enum";
    else if (node.children.some((c) => c.type === "interface"))
        kind = "interface";
    else if (node.namedChildren.find((c) => c.type === "modifiers")?.namedChildren.some((c) => c.type === "class_modifier" && c.text === "annotation"))
        kind = "interface";
    return { name, kind, headerEnd: childHeadEnd(node, "class_body", "enum_class_body"), hashNode: node };
}

function describeKotlinFunction(node, ctx) {
    const name = childFuncName(node);
    if (!name)
        return null;
    const headerEnd = childHeadEnd(node, "function_body");
    const fnIdx = node.namedChildren.findIndex((c) => c.type === "simple_identifier");
    const recvNode = fnIdx > 0 ? node.namedChildren.slice(0, fnIdx).find((c) => c.type === "user_type" || c.type === "nullable_type") : null;
    const recvType = recvNode?.namedChildren.filter((c) => c.type === "type_identifier").at(-1)?.text ??
        recvNode?.namedChildren.find((c) => c.type === "user_type")?.namedChildren.filter((c) => c.type === "type_identifier").at(-1)?.text ?? null;
    if (recvType)
        return { name, idName: `${recvType}.${name}`, owner: recvType, kind: "method", headerEnd, hashNode: node };
    return { name, kind: KOTLIN_TYPE_KINDS.has(ctx.enclosingKind ?? "file") ? "method" : "function", headerEnd, hashNode: node };
}

function describeKotlinProperty(node, ctx) {
    const name = node.namedChildren.find((c) => c.type === "variable_declaration")?.namedChildren.find((c) => c.type === "simple_identifier")?.text;
    if (!name)
        return null;
    if (KOTLIN_TYPE_KINDS.has(ctx.enclosingKind ?? "file"))
        return { name, kind: "field", headerEnd: headerEndBeforeAssignOrBrace(node), hashNode: node, owner: ctx.enclosingClass };
    if (ctx.enclosingKind === null)
        return { name, kind: "variable", headerEnd: headerEndBeforeAssignOrBrace(node), hashNode: node };
    return null;
}

function describeKotlin(node, ctx) {
    if (node.type === "class_declaration")
        return describeKotlinClass(node);
    if (node.type === "companion_object") {
        const name = childTypeName(node) ?? "Companion";
        return { name, kind: "class", headerEnd: childHeadEnd(node, "class_body"), hashNode: node };
    }
    if (node.type === "object_declaration" || node.type === "type_alias") {
        const name = childTypeName(node);
        if (!name)
            return null;
        return node.type === "object_declaration"
            ? { name, kind: "class", headerEnd: childHeadEnd(node, "class_body"), hashNode: node }
            : { name, kind: "type", headerEnd: headerEndBeforeAssignOrBrace(node), hashNode: node };
    }
    if (node.type === "function_declaration")
        return describeKotlinFunction(node, ctx);
    if (node.type === "secondary_constructor") {
        return ctx.enclosingClass ? { name: ctx.enclosingClass, kind: "method", headerEnd: childHeadEnd(node, "statements"), hashNode: node } : null;
    }
    if (node.type === "property_declaration")
        return describeKotlinProperty(node, ctx);
    return null;
}

function extractKotlinHeritage(node, classId, ctx) {
    const edges = [];
    for (const child of node.namedChildren) {
        if (child.type === "delegation_specifier") {
            const ci = child.namedChildren.find((c) => c.type === "constructor_invocation");
            const ut = (ci ?? child).namedChildren.find((c) => c.type === "user_type");
            const t = ut?.namedChildren.filter((c) => c.type === "type_identifier").at(-1);
            if (t)
                edges.push(withSite({ source: classId, relation: ci ? "extends" : "implements", name: t.text, file: ctx.rel }, t));
        }
    }
    return edges;
}

function kotlinAnnotationReferenceEdges(node, sourceId, ctx) {
    const edges = [];
    const mods = node.namedChildren.find((c) => c.type === "modifiers");
    if (!mods)
        return edges;
    for (const ann of mods.namedChildren) {
        if (ann.type !== "annotation")
            continue;
        const ut = ann.namedChildren.find((c) => c.type === "user_type") ??
            ann.namedChildren.find((c) => c.type === "constructor_invocation")?.namedChildren.find((c) => c.type === "user_type");
        const parsed = kotlinTypeNameAndArgs(ut, null);
        if (parsed?.typeName) {
            const imp = ctx.importedSymbols.get(parsed.typeName);
            edges.push(withSite({
                source: sourceId,
                relation: "references",
                name: imp ? imp.name : parsed.typeName,
                ...(imp?.specifier ? { specifier: imp.specifier } : {}),
                isAnnotation: true,
                file: ctx.rel,
            }, ann));
        }
    }
    return edges;
}

function kotlinNavigationChain(nav) {
    return extractNavigationChain(nav, "this_expression", "this");
}

function unwrapKotlinChainExpr(expr) {
    if (!expr || expr.type !== "call_expression")
        return null;
    const target = expr.namedChildren[0];
    if (target?.type === "simple_identifier")
        return { name: target.text, viaMember: false };
    if (target?.type === "navigation_expression") {
        const suf = target.namedChildren.find((c) => c.type === "navigation_suffix")?.namedChildren.find((c) => c.type === "simple_identifier");
        const recvExpr = target.namedChildren[0];
        return suf && recvExpr ? { name: suf.text, viaMember: true, receiverExpr: recvExpr } : null;
    }
    return null;
}

function unwrapKotlinCtorExpr(expr, ctx) {
    if (!expr || expr.type !== "call_expression")
        return null;
    const target = expr.namedChildren[0];
    if (target?.type !== "simple_identifier" || !/^[A-Z]/.test(target.text))
        return null;
    const imp = ctx.importedSymbols.get(target.text);
    return { typeName: imp ? imp.name : target.text, typeArgs: [] };
}

function kotlinReceiverExprName(expr) {
    return kotlinNavigationChain(expr) ?? null;
}

const KOTLIN_CALLEE_OPTS = {
    unwrapWrappers: false,
    selfNodeType: "this_expression",
    selfName: "this",
    pascalKinds: ["class", "struct", "interface", "function"],
};

function kotlinCalleeName(node, ctx) {
    return extractNavigationCalleeName(node, ctx, kotlinSpec, KOTLIN_CALLEE_OPTS);
}

function postWalkKotlinDefNode(node, desc, id, childCtx, out, edges, minted) {
    if (desc.kind !== "class" && desc.kind !== "struct")
        return;
    const pc = node.namedChildren.find((c) => c.type === "primary_constructor");
    if (!pc)
        return;
    for (const cp of pc.namedChildren) {
        if (cp.type !== "class_parameter")
            continue;
        if (!cp.children?.some((k) => k.type === "val" || k.type === "var" || k.text === "val" || k.text === "var"))
            continue;
        const pName = cp.namedChildren.find((c) => c.type === "simple_identifier")?.text;
        if (!pName)
            continue;
        const pId = `${ctxPathPrefix(childCtx.rel, childCtx.scope, pName, minted)}`;
        out.push({
            id: pId,
            name: pName,
            kind: "field",
            path: childCtx.rel,
            span: `L${cp.startPosition.row + 1}-L${cp.endPosition.row + 1}`,
            signature: cp.text.replace(/\s+/g, " ").trim(),
            exported: true,
            origin: "ast",
            body_hash: "",
            body_text: cp.text,
            summary_state: "pending",
            summary: null,
            crux: null,
            owner: desc.name,
        });
        edges.push(withSite({ source: id, relation: "contains", targetId: pId, file: childCtx.rel }, cp));
    }
}

function ctxPathPrefix(rel, scope, name, minted) {
    const base = `${rel}#${[...scope, name].join(".")}`;
    let id = base;
    let k = 2;
    while (minted.has(id))
        id = `${base}~${k++}`;
    minted.add(id);
    return id;
}

export const kotlinSpec = {
    kinds: KOTLIN_KINDS,
    callTypes: KOTLIN_CALL_TYPES,
    isTypeDecl: (kind) => KOTLIN_TYPE_KINDS.has(kind),
    describe: describeKotlin,
    collectImportedSymbols: collectKotlinImportedSymbols,
    collectFileExtras: collectKotlinExtras,
    collectNodeExtras: kotlinCollectNodeExtras,
    extractHeritage: extractKotlinHeritage,
    extractDefEdges: kotlinAnnotationReferenceEdges,
    isImport: (node) => node.type === "import_header",
    emitImportEdges: (node, ctx, edges) => {
        const spec = node.namedChildren.find((c) => c.type === "identifier")?.text ?? null;
        if (spec)
            edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, node));
    },
    calleeName: kotlinCalleeName,
    unwrapChainExpr: unwrapKotlinChainExpr,
    unwrapCtorExpr: unwrapKotlinCtorExpr,
    receiverExprName: kotlinReceiverExprName,
    firstClassSuperName: (node) => {
        const ds = node.namedChildren.find((c) => c.type === "delegation_specifier");
        const ci = ds?.namedChildren.find((c) => c.type === "constructor_invocation");
        const ut = (ci ?? ds)?.namedChildren.find((c) => c.type === "user_type");
        return ut?.namedChildren.filter((c) => c.type === "type_identifier").at(-1)?.text ?? null;
    },
    postWalkDefNode: postWalkKotlinDefNode,
};
