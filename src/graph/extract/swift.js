/**
 * Swift depth-tier extraction module.
 */
import { buildRecvChainFromExpr, extractNavigationCalleeName, extractNavigationChain, headerEndBeforeAssignOrBrace, withSite } from "./core.js";

const SWIFT_KINDS = {
    class_declaration: "class",
    protocol_declaration: "interface",
    function_declaration: "function",
    protocol_function_declaration: "method",
    init_declaration: "method",
    typealias_declaration: "type",
    property_declaration: "variable",
};

const SWIFT_CALL_TYPES = new Set(["call_expression"]);
const SWIFT_TYPE_KINDS = new Set(["class", "struct", "enum", "interface", "module"]);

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

function swiftTypeNameAndArgs(typeNode) {
    if (!typeNode)
        return null;
    if (typeNode.type === "optional_type") {
        return swiftTypeNameAndArgs(typeNode.namedChildren.find((c) => c.type === "user_type" || c.type === "optional_type"));
    }
    if (typeNode.type !== "user_type")
        return null;
    const ids = typeNode.namedChildren.filter((c) => c.type === "type_identifier");
    const typeName = ids.at(-1)?.text ?? null;
    if (!typeName)
        return null;
    const argsNode = typeNode.namedChildren.find((c) => c.type === "type_arguments");
    const typeArgs = [];
    for (const arg of argsNode?.namedChildren ?? []) {
        const parsed = swiftTypeNameAndArgs(arg);
        if (parsed?.typeName)
            typeArgs.push(parsed.typeName);
    }
    return { typeName, typeArgs };
}

function swiftDefName(node) {
    if (node.type === "class_declaration") {
        if (node.children.some((c) => c.type === "extension")) {
            const ut = node.namedChildren.find((c) => c.type === "user_type");
            const ids = ut?.namedChildren.filter((c) => c.type === "type_identifier") ?? [];
            return ids.at(-1)?.text ?? null;
        }
        return childTypeName(node);
    }
    if (node.type === "protocol_declaration")
        return childTypeName(node);
    if (node.type === "function_declaration" || node.type === "protocol_function_declaration")
        return childFuncName(node);
    if (node.type === "init_declaration") {
        const owner = node.parent?.parent;
        return owner ? swiftDefName(owner) : null;
    }
    return null;
}

function swiftReturnTypeNode(fnNode) {
    const wrapped = fnNode.namedChildren.find((c) => c.type === "function_result")
        ?.namedChildren.find((c) => c.type === "user_type" || c.type === "optional_type");
    if (wrapped)
        return wrapped;
    // tree-sitter-swift places the return type directly on function_declaration
    const arrowIdx = fnNode.children.findIndex((c) => c.type === "->");
    if (arrowIdx >= 0) {
        const afterArrow = fnNode.children.slice(arrowIdx + 1).find((c) => c.type === "user_type" || c.type === "optional_type");
        if (afterArrow)
            return afterArrow;
    }
    return fnNode.namedChildren.find((c) => c.type === "user_type" || c.type === "optional_type") ?? null;
}

function recordSwiftPropertyExtras(node, scopePath, enclosingClass, ctx, state) {
    const pname = node.namedChildren.find((c) => c.type === "pattern")?.namedChildren.find((c) => c.type === "simple_identifier")?.text;
    if (!pname)
        return;
    const typeAnn = node.namedChildren.find((c) => c.type === "type_annotation")
        ?.namedChildren.find((c) => c.type === "user_type" || c.type === "optional_type");
    const parsed = swiftTypeNameAndArgs(typeAnn);
    const isField = node.parent?.type === "class_body" || node.parent?.type === "protocol_body";
    const target = isField ? (enclosingClass ?? scopePath) : scopePath;
    if (parsed?.typeArgs?.length) {
        state.varTypeArgs.set(`${target}|${pname}`, parsed.typeArgs);
        if (isField) {
            state.varTypeArgs.set(`${target}|self.${pname}`, parsed.typeArgs);
            if (enclosingClass)
                state.varTypeArgs.set(`${target}|${enclosingClass}.${pname}`, parsed.typeArgs);
        }
    }
    const initCall = node.namedChildren.find((c) => c.type === "call_expression");
    if (!initCall)
        return;
    const ch = buildRecvChainFromExpr(initCall, {
        ...ctx,
        scope: target ? target.split(".") : [],
        enclosingClass,
        varTypeArgs: state.varTypeArgs,
        extraReturnTypes: state.extraReturnTypes,
        varRecvChains: state.varRecvChains,
    }, swiftSpec);
    if (ch)
        state.varRecvChains.set(`${target}|${pname}`, ch);
}

function visitSwiftExtrasNode(node, scopePath, enclosingClass, ctx, state) {
    if (node.type === "parameter") {
        const pname = node.namedChildren.filter((c) => c.type === "simple_identifier").at(-1)?.text;
        const parsed = swiftTypeNameAndArgs(node.namedChildren.find((c) => c.type === "user_type" || c.type === "optional_type"));
        if (pname && parsed?.typeArgs?.length)
            state.varTypeArgs.set(`${scopePath}|${pname}`, parsed.typeArgs);
    }
    else if (node.type === "property_declaration") {
        recordSwiftPropertyExtras(node, scopePath, enclosingClass, ctx, state);
    }
    else if ((node.type === "function_declaration" || node.type === "protocol_function_declaration") && !enclosingClass) {
        const fnName = childFuncName(node);
        const retParsed = swiftTypeNameAndArgs(swiftReturnTypeNode(node));
        if (fnName && retParsed?.typeName)
            state.extraReturnTypes.set(fnName, retParsed.typeName);
    }

    const dn = swiftDefName(node);
    const nextScope = dn ? (scopePath ? `${scopePath}.${dn}` : dn) : scopePath;
    const isType = node.type === "class_declaration" || node.type === "protocol_declaration";
    const nextCls = isType ? (dn ?? enclosingClass) : enclosingClass;
    for (const c of node.namedChildren ?? [])
        visitSwiftExtrasNode(c, nextScope, nextCls, ctx, state);
}

function collectSwiftExtras(root, ctx) {
    const state = {
        varTypeArgs: new Map(),
        extraReturnTypes: new Map(),
        varRecvChains: new Map(),
    };
    visitSwiftExtrasNode(root, "", null, ctx, state);
    return state;
}

function swiftCollectNodeExtras(node, desc, ctx) {
    const extras = {};
    if (SWIFT_TYPE_KINDS.has(desc.kind)) {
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
    }
    if ((desc.kind === "function" || desc.kind === "method") && !ctx.bindings.getNodeReturnType?.(node)) {
        const retParsed = swiftTypeNameAndArgs(swiftReturnTypeNode(node));
        if (retParsed?.typeName)
            extras.returnType = retParsed.typeName;
    }
    return extras;
}

function describeSwiftClass(node) {
    const kw = node.children.find((c) => c.type === "class" || c.type === "struct" || c.type === "enum" || c.type === "actor" || c.type === "extension")?.type;
    const name = kw === "extension"
        ? (node.namedChildren.find((c) => c.type === "user_type")?.namedChildren.filter((c) => c.type === "type_identifier").at(-1)?.text ?? null)
        : childTypeName(node);
    if (!name)
        return null;
    const kind = kw === "extension" ? "module" : kw === "struct" ? "struct" : kw === "enum" ? "enum" : "class";
    return { name, kind, headerEnd: childHeadEnd(node, "class_body", "enum_class_body"), hashNode: node };
}

function swiftArity(node) {
    const params = node.children.filter((c) => c.type === "parameter");
    const defaults = node.children.filter((c) => c.type === "=").length;
    const hasVariadic = params.some((p) => p.children.some((c) => c.type === "..."));
    const arity = Math.max(0, params.length - defaults);
    return hasVariadic || defaults > 0 ? { arity, variadic: true } : { arity };
}

function describeSwiftProperty(node, ctx) {
    const name = node.namedChildren.find((c) => c.type === "pattern")?.namedChildren.find((c) => c.type === "simple_identifier")?.text;
    if (!name)
        return null;
    if (SWIFT_TYPE_KINDS.has(ctx.enclosingKind ?? "file") && ctx.enclosingClass)
        return { name, kind: "field", headerEnd: headerEndBeforeAssignOrBrace(node), hashNode: node, owner: ctx.enclosingClass };
    if (ctx.enclosingKind === null)
        return { name, kind: "variable", headerEnd: headerEndBeforeAssignOrBrace(node), hashNode: node };
    return null;
}

function describeSwift(node, ctx) {
    if (node.type === "class_declaration")
        return describeSwiftClass(node);
    if (node.type === "protocol_declaration" || node.type === "typealias_declaration") {
        const name = childTypeName(node);
        if (!name)
            return null;
        return node.type === "protocol_declaration"
            ? { name, kind: "interface", headerEnd: childHeadEnd(node, "protocol_body"), hashNode: node }
            : { name, kind: "type", headerEnd: headerEndBeforeAssignOrBrace(node), hashNode: node };
    }
    if (node.type === "function_declaration" || node.type === "protocol_function_declaration") {
        const name = childFuncName(node);
        if (!name)
            return null;
        const kind = node.type === "protocol_function_declaration" || SWIFT_TYPE_KINDS.has(ctx.enclosingKind ?? "file") ? "method" : "function";
        return { name, kind, headerEnd: childHeadEnd(node, "function_body"), hashNode: node, ...swiftArity(node) };
    }
    if (node.type === "init_declaration") {
        return ctx.enclosingClass
            ? { name: ctx.enclosingClass, kind: "method", headerEnd: childHeadEnd(node, "function_body"), hashNode: node, ...swiftArity(node) }
            : null;
    }
    if (node.type === "property_declaration")
        return describeSwiftProperty(node, ctx);
    return null;
}

function extractSwiftHeritage(node, classId, ctx) {
    const edges = [];
    let specIdx = 0;
    const isSwiftClass = node.children?.some((c) => c.type === "class");
    for (const child of node.namedChildren) {
        if (child.type === "inheritance_specifier") {
            const ids = child.namedChildren.find((c) => c.type === "user_type")?.namedChildren.filter((c) => c.type === "type_identifier");
            const t = ids?.at(-1);
            if (t) {
                const relKind = isSwiftClass && specIdx === 0 ? "extends" : "implements";
                edges.push(withSite({ source: classId, relation: relKind, name: t.text, file: ctx.rel }, t));
                specIdx++;
            }
        }
    }
    return edges;
}

function swiftNavigationChain(nav) {
    return extractNavigationChain(nav, "self_expression", "self");
}

function unwrapSwiftChainExpr(expr) {
    let cur = expr;
    while (cur && (cur.type === "try_expression" || cur.type === "await_expression"))
        cur = cur.namedChildren[0];
    if (!cur || cur.type !== "call_expression")
        return null;
    let target = cur.namedChildren[0];
    while (target && (target.type === "try_expression" || target.type === "await_expression"))
        target = target.namedChildren[0];
    if (target?.type === "simple_identifier")
        return { name: target.text, viaMember: false };
    if (target?.type === "navigation_expression") {
        const suf = target.namedChildren.find((c) => c.type === "navigation_suffix")?.namedChildren.find((c) => c.type === "simple_identifier");
        const recvExpr = target.namedChildren[0];
        return suf && recvExpr ? { name: suf.text, viaMember: true, receiverExpr: recvExpr } : null;
    }
    return null;
}

function unwrapSwiftCtorExpr(expr) {
    let cur = expr;
    while (cur && (cur.type === "try_expression" || cur.type === "await_expression"))
        cur = cur.namedChildren[0];
    if (!cur || cur.type !== "call_expression")
        return null;
    const target = cur.namedChildren[0];
    if (target?.type !== "simple_identifier" || !/^[A-Z]/.test(target.text))
        return null;
    return { typeName: target.text, typeArgs: [] };
}

const SWIFT_CALLEE_OPTS = {
    unwrapWrappers: true,
    selfNodeType: "self_expression",
    selfName: "self",
    pascalKinds: ["class", "struct", "enum", "function"],
};

function swiftCalleeName(node, ctx) {
    return extractNavigationCalleeName(node, ctx, swiftSpec, SWIFT_CALLEE_OPTS);
}

export const swiftSpec = {
    kinds: SWIFT_KINDS,
    callTypes: SWIFT_CALL_TYPES,
    isTypeDecl: (kind) => SWIFT_TYPE_KINDS.has(kind),
    describe: describeSwift,
    collectImportedSymbols: () => new Map(),
    collectFileExtras: collectSwiftExtras,
    collectNodeExtras: swiftCollectNodeExtras,
    extractHeritage: extractSwiftHeritage,
    isImport: (node) => node.type === "import_declaration",
    emitImportEdges: (node, ctx, edges) => {
        const spec = node.namedChildren.find((c) => c.type === "identifier")?.text ?? null;
        if (spec)
            edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, node));
    },
    calleeName: swiftCalleeName,
    unwrapChainExpr: unwrapSwiftChainExpr,
    unwrapCtorExpr: unwrapSwiftCtorExpr,
    receiverExprName: (expr) => swiftNavigationChain(expr) ?? null,
    isImplicitSelfCall: (callee, ctx) => Boolean(!callee.viaMember && !callee.kinds && ctx.enclosingClass && !/^[A-Z]/.test(callee.name)),
    argCount: (node) => {
        const suffix = node.namedChildren.find((c) => c.type === "call_suffix");
        if (!suffix)
            return undefined;
        const args = suffix.namedChildren
            .find((c) => c.type === "value_arguments")
            ?.namedChildren.filter((c) => c.type === "value_argument").length ?? 0;
        const trailing = suffix.namedChildren.some((c) => c.type === "lambda_literal") ? 1 : 0;
        return args + trailing;
    },
    firstClassSuperName: (node) => {
        if (!node.children?.some((c) => c.type === "class"))
            return null;
        const spec = node.namedChildren.find((c) => c.type === "inheritance_specifier");
        const ids = spec?.namedChildren
            .find((c) => c.type === "user_type")
            ?.namedChildren.filter((c) => c.type === "type_identifier");
        return ids?.length ? ids[ids.length - 1].text : null;
    },
};
