/**
 * Go depth-tier extraction module.
 */
import { buildRecvChainFromExpr, withSite } from "./core.js";
import { goReceiverTypeOf, goReceiverVarOf } from "./bindings.js";

const GO_KINDS = {
    function_declaration: "function",
    method_declaration: "method",
};

const GO_CALL_TYPES = new Set(["call_expression"]);
const GO_TYPE_KINDS = new Set(["struct", "interface", "type"]);

function goImportSpecifier(node) {
    const path = node.childForFieldName("path") ?? node.namedChildren.at(-1);
    return path ? path.text.replace(/^["`]|["`]$/g, "") : null;
}

function collectGoImportedPackages(root) {
    const out = new Map();
    const visitGoNode = (node) => {
        if (node.type === "import_spec") {
            const specifier = goImportSpecifier(node);
            if (specifier) {
                const aliasNode = node.childForFieldName("name") ??
                    node.namedChildren.find((c) => c.type === "package_identifier" || c.type === "blank_identifier" || c.type === "dot");
                const rawLocal = aliasNode ? aliasNode.text : specifier.split("/").pop()?.replace(/^v\d+$/, "") || specifier.split("/").slice(-2, -1)[0];
                if (rawLocal && rawLocal !== "_" && rawLocal !== ".") {
                    out.set(rawLocal, { specifier, isNamespace: true });
                }
            }
            return;
        }
        for (const child of node.namedChildren)
            visitGoNode(child);
    };
    visitGoNode(root);
    return out;
}

function goUnwrapTypeArg(typeNode) {
    if (!typeNode)
        return null;
    if (typeNode.type === "type_elem")
        return goUnwrapTypeArg(typeNode.namedChildren[0]);
    if (typeNode.type === "pointer_type")
        return goUnwrapTypeArg(typeNode.namedChildren.at(-1));
    if (typeNode.type === "parenthesized_type")
        return goUnwrapTypeArg(typeNode.namedChildren[0]);
    if (typeNode.type === "generic_type")
        return goUnwrapTypeArg(typeNode.childForFieldName("type") ?? typeNode.namedChildren[0]);
    if (typeNode.type === "type_identifier")
        return typeNode.text;
    if (typeNode.type === "qualified_type")
        return typeNode.childForFieldName("name")?.text ?? null;
    return null;
}

function goTypeArgsFromNode(typeNode) {
    if (!typeNode)
        return [];
    if (typeNode.type === "pointer_type" || typeNode.type === "parenthesized_type")
        return goTypeArgsFromNode(typeNode.namedChildren.at(-1));
    if (typeNode.type !== "generic_type")
        return [];
    const argsNode = typeNode.childForFieldName("type_arguments") ?? typeNode.namedChildren.find((c) => c.type === "type_arguments");
    const out = [];
    for (const arg of argsNode?.namedChildren ?? []) {
        const t = goUnwrapTypeArg(arg);
        if (t)
            out.push(t);
    }
    return out;
}

function goDefName(node) {
    if (node.type === "method_declaration") {
        const name = node.childForFieldName("name")?.text;
        if (!name)
            return null;
        const recv = goReceiverTypeOf(node);
        return recv ? `${recv}.${name}` : name;
    }
    if (node.type === "function_declaration" || node.type === "type_spec")
        return node.childForFieldName("name")?.text ?? null;
    return null;
}

function recordGoShortVarNode(node, scopePath, ctx, varTypeArgs, varRecvChains) {
    const names = node.childForFieldName("left")?.namedChildren ?? [];
    const exprs = node.childForFieldName("right")?.namedChildren ?? [];
    for (let i = 0; i < names.length && i < exprs.length; i++) {
        const nameNode = names[i];
        const rawExpr = exprs[i];
        if (nameNode?.type !== "identifier" || nameNode.text === "_" || !rawExpr)
            continue;
        const expr = rawExpr.type === "unary_expression"
            ? (rawExpr.namedChildren.find((c) => c.type === "composite_literal") ?? rawExpr)
            : rawExpr;
        if (expr.type === "composite_literal") {
            const args = goTypeArgsFromNode(expr.childForFieldName("type"));
            if (args.length > 0)
                varTypeArgs.set(`${scopePath}|${nameNode.text}`, args);
        }
        else if (expr.type === "call_expression") {
            const ch = buildRecvChainFromExpr(expr, {
                ...ctx,
                scope: scopePath ? scopePath.split(".") : [],
                varTypeArgs,
                varRecvChains,
            }, goSpec);
            if (ch)
                varRecvChains.set(`${scopePath}|${nameNode.text}`, ch);
        }
    }
}

function visitGoExtrasNode(node, scopePath, ctx, varTypeArgs, varRecvChains) {
    if (node.type === "parameter_declaration" || node.type === "variadic_parameter_declaration") {
        const args = goTypeArgsFromNode(node.childForFieldName("type") ?? node.namedChildren.at(-1));
        if (args.length > 0) {
            for (const id of node.namedChildren.filter((c) => c.type === "identifier"))
                varTypeArgs.set(`${scopePath}|${id.text}`, args);
        }
    }
    else if (node.type === "short_var_declaration") {
        recordGoShortVarNode(node, scopePath, ctx, varTypeArgs, varRecvChains);
    }

    const dn = goDefName(node);
    const nextScope = dn ? (scopePath ? `${scopePath}.${dn}` : dn) : scopePath;
    for (const c of node.namedChildren ?? [])
        visitGoExtrasNode(c, nextScope, ctx, varTypeArgs, varRecvChains);
}

function collectGoExtras(root, ctx) {
    const varTypeArgs = new Map();
    const varRecvChains = new Map();
    const sameFileCallables = new Set();

    for (const child of root.namedChildren ?? []) {
        if (child.type === "function_declaration") {
            const n = child.childForFieldName("name")?.text;
            if (n)
                sameFileCallables.add(n);
        }
    }

    visitGoExtrasNode(root, "", ctx, varTypeArgs, varRecvChains);
    return { varTypeArgs, varRecvChains, sameFileCallables };
}

function goCollectNodeExtras(node, desc) {
    if (!GO_TYPE_KINDS.has(desc.kind))
        return {};
    const tp = node.childForFieldName("type_parameters") ?? node.namedChildren.find((c) => c.type === "type_parameter_list");
    if (!tp)
        return {};
    const typeParams = [];
    for (const p of tp.namedChildren ?? []) {
        if (p.type === "type_parameter_declaration") {
            for (const id of p.namedChildren.filter((c) => c.type === "identifier"))
                typeParams.push(id.text);
        }
    }
    return typeParams.length > 0 ? { typeParams } : {};
}

function describeGoCallable(node) {
    const name = node.childForFieldName("name")?.text;
    if (!name)
        return null;
    const body = node.childForFieldName("body");
    const headerEnd = body ? body.startIndex : node.endIndex;
    if (node.type === "function_declaration")
        return { name, kind: "function", headerEnd, hashNode: node };
    const recv = goReceiverTypeOf(node);
    return {
        name,
        idName: recv ? `${recv}.${name}` : name,
        ...(recv ? { owner: recv } : {}),
        kind: "method",
        headerEnd,
        hashNode: node,
    };
}

function describeGoTypeSpec(node) {
    const name = node.childForFieldName("name")?.text;
    if (!name)
        return null;
    const type = node.childForFieldName("type");
    const kind = type?.type === "struct_type" ? "struct" : type?.type === "interface_type" ? "interface" : "type";
    const headerEnd = type && (kind === "struct" || kind === "interface") ? type.startIndex : node.endIndex;
    return { name, kind, headerEnd, hashNode: node };
}

function describeGo(node, ctx) {
    if (node.type === "function_declaration" || node.type === "method_declaration")
        return describeGoCallable(node);
    if (node.type === "type_spec")
        return describeGoTypeSpec(node);
    if (node.type === "method_elem") {
        const name = node.namedChildren.find((c) => c.type === "field_identifier")?.text;
        return name ? { name, kind: "method", headerEnd: node.endIndex, hashNode: node } : null;
    }
    if (node.type === "field_declaration" && ctx.enclosingKind === "struct") {
        const fName = node.childForFieldName("name")?.text;
        return fName ? { name: fName, kind: "field", headerEnd: node.endIndex, hashNode: node, owner: ctx.enclosingClass } : null;
    }
    if ((node.type === "const_spec" || node.type === "var_spec") && ctx.enclosingKind === null) {
        const name = node.childForFieldName("name")?.text;
        if (name && name !== "_")
            return { name, kind: node.type === "const_spec" ? "constant" : "variable", headerEnd: node.endIndex, hashNode: node };
    }
    return null;
}

function goEmbeddedTypeName(t) {
    if (!t)
        return null;
    if (t.type === "type_identifier")
        return t.text;
    if (t.type === "qualified_type")
        return t.childForFieldName("name")?.text ?? null;
    return null;
}

function collectGoInterfaceEmbeds(ifaceNode, classId, rel, edges) {
    for (const elem of ifaceNode.namedChildren) {
        if (elem.type !== "type_elem")
            continue;
        for (const t of elem.namedChildren) {
            const name = goEmbeddedTypeName(t);
            if (name)
                edges.push(withSite({ source: classId, relation: "extends", name, file: rel }, t));
        }
    }
}

function extractGoHeritage(node, classId, ctx) {
    const edges = [];
    const ifaceNode = node.childForFieldName("type");
    if (ifaceNode?.type === "interface_type") {
        collectGoInterfaceEmbeds(ifaceNode, classId, ctx.rel, edges);
        return edges;
    }
    if (ifaceNode?.type === "struct_type") {
        const list = ifaceNode.namedChildren.find((c) => c.type === "field_declaration_list");
        for (const fd of list?.namedChildren ?? []) {
            if (fd.type !== "field_declaration" || fd.childForFieldName("name"))
                continue;
            let t = fd.childForFieldName("type") ?? fd.namedChildren[0];
            if (t?.type === "pointer_type")
                t = t.namedChildren.at(-1);
            const name = goEmbeddedTypeName(t);
            if (name)
                edges.push(withSite({ source: classId, relation: "extends", name, file: ctx.rel }, fd));
        }
    }
    return edges;
}

function goMemberChain(operand, depth = 0) {
    if (!operand || depth > 4)
        return undefined;
    if (operand.type === "identifier")
        return operand.text;
    if (operand.type === "selector_expression") {
        const inner = goMemberChain(operand.childForFieldName("operand"), depth + 1);
        const field = (operand.childForFieldName("field") ?? operand.namedChildren.at(-1))?.text;
        return inner && field ? `${inner}.${field}` : (field ?? inner);
    }
    return undefined;
}

function unwrapGoChainExpr(expr) {
    if (!expr || expr.type !== "call_expression")
        return null;
    const fn = expr.childForFieldName("function");
    if (!fn)
        return null;
    if (fn.type === "identifier")
        return { name: fn.text, viaMember: false };
    if (fn.type === "selector_expression") {
        const field = fn.childForFieldName("field") ?? fn.namedChildren.at(-1);
        const operand = fn.childForFieldName("operand");
        return field && operand ? { name: field.text, viaMember: true, receiverExpr: operand } : null;
    }
    return null;
}

function goReceiverExprName(expr) {
    return goMemberChain(expr) ?? null;
}

function goCalleeName(node, ctx) {
    const fn = node.childForFieldName("function");
    if (!fn)
        return null;
    if (fn.type === "identifier")
        return { name: fn.text, viaMember: false, siteNode: fn };
    if (fn.type === "selector_expression") {
        const p = fn.childForFieldName("field") ?? fn.namedChildren.at(-1);
        if (!p)
            return null;
        const operand = fn.childForFieldName("operand");
        const receiver = goMemberChain(operand);
        if (receiver)
            return { name: p.text, viaMember: true, receiver, siteNode: p };
        const recvChain = operand ? buildRecvChainFromExpr(operand, ctx, goSpec) : null;
        return { name: p.text, viaMember: true, recvChain: recvChain ?? undefined, siteNode: p };
    }
    return null;
}

export const goSpec = {
    kinds: GO_KINDS,
    callTypes: GO_CALL_TYPES,
    isTypeDecl: (kind) => GO_TYPE_KINDS.has(kind),
    describe: describeGo,
    collectImportedSymbols: collectGoImportedPackages,
    collectFileExtras: collectGoExtras,
    collectNodeExtras: goCollectNodeExtras,
    extractHeritage: extractGoHeritage,
    receiverVarFor: (node) => (node.type === "method_declaration" ? goReceiverVarOf(node) : undefined),
    isImport: (node) => node.type === "import_spec",
    emitImportEdges: (node, ctx, edges) => {
        const spec = goImportSpecifier(node);
        if (spec)
            edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, node));
    },
    calleeName: goCalleeName,
    unwrapChainExpr: unwrapGoChainExpr,
    receiverExprName: goReceiverExprName,
};
