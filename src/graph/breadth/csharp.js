import { enclosingContainerDef, firstBreadthDesc, pushHeritageEdge, resolveBreadthNodeBindings } from "./shared.js";

export function extractCSharpImports(n, specs, aliases) {
    if (n.type !== "using_directive")
        return;
    const ne = firstBreadthDesc(n, "name_equals");
    const aliasId = ne ? firstBreadthDesc(ne, "identifier")?.text?.trim() : null;
    const q = firstBreadthDesc(n, "qualified_name");
    const id = !q && !ne ? firstBreadthDesc(n, "identifier") : null;
    const ns = (q ?? id)?.text?.trim();
    if (ns && !/^System(?:\.|$)|^Microsoft(?:\.|$)/.test(ns)) {
        specs.push(ns);
        if (aliasId && aliases)
            aliases.set(aliasId, ns);
    }
}

function csTypeInfo(node) {
    if (!node)
        return null;
    if (node.type === "identifier")
        return node.text === "var" ? null : { type: node.text, typeArgs: null };
    if (node.type === "qualified_name") {
        const name = node.childForFieldName?.("name")?.text;
        return name ? { type: name, typeArgs: null } : null;
    }
    if (node.type === "generic_name") {
        const base = node.namedChildren.find((c) => c.type === "identifier")?.text;
        if (!base)
            return null;
        const ta = node.namedChildren.find((c) => c.type === "type_argument_list");
        const typeArgs = ta ? ta.namedChildren.map((c) => csTypeInfo(c)?.type).filter(Boolean) : null;
        return { type: base, typeArgs: typeArgs?.length ? typeArgs : null };
    }
    if (node.type === "nullable_type")
        return csTypeInfo(node.namedChild?.(0));
    return null;
}

function csEnclosingClass(node) {
    for (let cur = node?.parent; cur; cur = cur.parent) {
        if (cur.type === "class_declaration" || cur.type === "struct_declaration" ||
            cur.type === "record_declaration" || cur.type === "interface_declaration") {
            return cur.childForFieldName?.("name")?.text?.trim() ?? null;
        }
    }
    return null;
}

function collectCSharpTypeParams(n, typeParamsByType) {
    const name = n.childForFieldName?.("name")?.text;
    const tpl = n.namedChildren.find((c) => c.type === "type_parameter_list");
    if (!name || !tpl)
        return;
    const tps = [];
    for (let i = 0; i < tpl.namedChildCount; i++) {
        const tp = tpl.namedChild(i);
        const id = tp?.type === "type_parameter"
            ? tp.childForFieldName?.("name")?.text ?? tp.namedChildren.find((c) => c.type === "identifier")?.text
            : null;
        if (id)
            tps.push(id);
    }
    if (tps.length > 0)
        typeParamsByType.set(name, tps);
}

const CSHARP_TYPE_DECL_KINDS = new Set(["class_declaration", "struct_declaration", "record_declaration", "interface_declaration"]);

function visitCSharpContextNode(n, typeParamsByType, fnReturns) {
    if (CSHARP_TYPE_DECL_KINDS.has(n.type)) {
        collectCSharpTypeParams(n, typeParamsByType);
    }
    else if (n.type === "method_declaration") {
        const name = n.childForFieldName?.("name")?.text;
        const retInfo = csTypeInfo(n.childForFieldName?.("returns"));
        const owner = csEnclosingClass(n);
        if (name && retInfo?.type)
            fnReturns.set(owner ? `${owner}.${name}` : name, retInfo);
    }
    for (let i = 0; i < (n.namedChildCount ?? 0); i++)
        visitCSharpContextNode(n.namedChild(i), typeParamsByType, fnReturns);
}

export function createCSharpExtractorContext(root) {
    const typeParamsByType = new Map();
    const fnReturns = new Map();
    const fnBindingsCache = new WeakMap();
    visitCSharpContextNode(root, typeParamsByType, fnReturns);
    return { typeParamsByType, fnReturns, fnBindingsCache };
}

function collectCSharpFnBindings(fnNode, ctx) {
    const vars = new Map();
    const owner = csEnclosingClass(fnNode);
    if (owner)
        vars.set("this", { type: owner, typeArgs: null });
    const scan = (n) => {
        if ((n.type === "method_declaration" || n.type === "constructor_declaration") && n !== fnNode)
            return;
        if (n.type === "parameter") {
            const ti = csTypeInfo(n.childForFieldName?.("type"));
            const id = n.childForFieldName?.("name")?.text;
            if (id && ti?.type)
                vars.set(id, ti);
        }
        else if (n.type === "local_declaration_statement") {
            const vd = n.namedChildren.find((c) => c.type === "variable_declaration");
            const declType = csTypeInfo(vd?.childForFieldName?.("type"));
            for (let i = 0; i < (vd?.namedChildCount ?? 0); i++) {
                const dec = vd.namedChild(i);
                if (dec?.type !== "variable_declarator")
                    continue;
                const vname = dec.childForFieldName?.("name")?.text ?? dec.namedChildren.find((c) => c.type === "identifier")?.text;
                const init = dec.namedChildren.find((c) => c.type === "object_creation_expression" || c.type === "invocation_expression");
                let info = declType;
                if (!info && init?.type === "object_creation_expression")
                    info = csTypeInfo(init.childForFieldName?.("type"));
                if (vname && info?.type)
                    vars.set(vname, info);
            }
        }
        for (let i = 0; i < (n.namedChildCount ?? 0); i++)
            scan(n.namedChild(i));
    };
    scan(fnNode);
    return vars;
}

function resolveCSharpNodeBindings(node, ctx) {
    return resolveBreadthNodeBindings(node, ctx, "method_declaration", "constructor_declaration", collectCSharpFnBindings);
}

function resolveCSharpChainBase(cur, nameNode, ctx, chain) {
    if (!cur || chain.length === 0 || cur.type !== "identifier")
        return null;
    if (cur.text === "this" || cur.text === "base") {
        const cls = csEnclosingClass(nameNode);
        return cls ? { recvType: cls, chain } : null;
    }
    const b = resolveCSharpNodeBindings(nameNode, ctx)?.get(cur.text);
    if (b?.type) {
        return {
            recvType: b.type,
            ...(b.typeArgs ? { typeArgs: b.typeArgs } : {}),
            chain,
        };
    }
    return /^[A-Z]/.test(cur.text) ? { recvType: cur.text, chain } : null;
}

function unwindCSharpCallChain(recv, nameNode, ctx) {
    const chain = [];
    let cur = recv;
    for (let depth = 0; cur?.type === "invocation_expression" && depth < 8; depth++) {
        const fn = cur.childForFieldName?.("function");
        if (fn?.type === "member_access_expression") {
            const m = fn.childForFieldName?.("name")?.text;
            if (!m)
                return null;
            chain.unshift(m);
            cur = fn.childForFieldName?.("expression");
        }
        else if (fn?.type === "identifier") {
            return { factoryName: fn.text, chain };
        }
        else {
            return null;
        }
    }
    return resolveCSharpChainBase(cur, nameNode, ctx, chain);
}

function resolveCSharpMemberAccess(parent, nameNode, ctx, importAliases) {
    const expr = parent.childForFieldName?.("expression");
    if (!expr)
        return { viaMember: true };
    if (expr.type === "invocation_expression") {
        const recvChain = unwindCSharpCallChain(expr, nameNode, ctx);
        return recvChain ? { viaMember: true, recvChain } : { viaMember: true };
    }
    if (expr.type !== "identifier")
        return { viaMember: true };
    if (expr.text === "this" || expr.text === "base") {
        const cls = csEnclosingClass(nameNode);
        return cls ? { viaMember: true, recvType: cls } : { viaMember: true };
    }
    const b = resolveCSharpNodeBindings(nameNode, ctx)?.get(expr.text);
    if (b?.type) {
        return {
            viaMember: true,
            recvType: b.type,
            ...(b.typeArgs ? { recvTypeArgs: b.typeArgs } : {}),
        };
    }
    if (/^[A-Z]/.test(expr.text)) {
        const aliased = importAliases?.get?.(expr.text);
        return aliased
            ? { viaMember: true, recvType: expr.text, viaAlias: aliased }
            : { viaMember: true, recvType: expr.text };
    }
    return { viaMember: true };
}

function isInsideObjectCreation(parent) {
    let cur = parent;
    for (let d = 0; cur && d < 3; d++) {
        if (cur.type === "object_creation_expression")
            return true;
        cur = cur.parent;
    }
    return false;
}

export function createCSharpCallResolver(ctx, importAliases) {
    return (nameNode) => {
        const parent = nameNode.parent;
        if (!parent)
            return null;
        if (isInsideObjectCreation(parent))
            return { kinds: ["class", "struct"] };
        if (parent.type === "member_access_expression")
            return resolveCSharpMemberAccess(parent, nameNode, ctx, importAliases);
        if (parent.type === "invocation_expression") {
            const cls = csEnclosingClass(nameNode);
            if (cls)
                return { viaMember: true, recvType: cls, implicitSelf: true };
        }
        return null;
    };
}

export function extractCSharpExtras(root, rel, defs, rawEdges) {
    const visit = (n) => {
        if (n.type === "base_list") {
            for (let i = 0; i < n.namedChildCount; i++) {
                const ch = n.namedChild(i);
                const id = ch?.type === "identifier"
                    ? ch.text
                    : ch?.type === "generic_name"
                        ? firstBreadthDesc(ch, "identifier")?.text
                        : ch?.type === "qualified_name" ? ch.childForFieldName?.("name")?.text : null;
                pushHeritageEdge(defs, rawEdges, rel, n, "extends", id);
            }
        }
        else if (n.type === "attribute") {
            const nameNode = n.childForFieldName?.("name") ?? n.namedChild?.(0);
            const rawAttr = nameNode?.type === "qualified_name" ? nameNode.childForFieldName?.("name")?.text : nameNode?.text;
            const attrName = rawAttr?.trim();
            if (attrName && attrName !== "AttributeUsage") {
                const targetDef = enclosingContainerDef(defs, n.parent?.parent?.startIndex ?? n.startIndex);
                if (targetDef) {
                    rawEdges.push({
                        source: targetDef.id,
                        relation: "references",
                        file: rel,
                        name: attrName,
                        ...(attrName.endsWith("Attribute") ? {} : { altName: `${attrName}Attribute` }),
                        line: n.startPosition.row + 1,
                    });
                }
            }
        }
        for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
            const c = n.namedChild(i);
            if (c)
                visit(c);
        }
    };
    visit(root);
}
