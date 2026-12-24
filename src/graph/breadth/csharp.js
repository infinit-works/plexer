import { enclosingContainerDef, firstBreadthDesc, pushHeritageEdge, resolveBreadthNodeBindings, walkBreadth } from "./shared.js";

const CS_TYPE_DECLS = new Set(["class_declaration", "struct_declaration", "record_declaration", "interface_declaration"]);
const CS_BCL_NS_RE = /^(?:System|System\.(?:Collections|ComponentModel|Data|Diagnostics|Drawing|Globalization|IO|Linq|Net|Numerics|Reflection|Resources|Runtime|Security|Text|Threading|Timers|Web|Windows)|Microsoft\.(?:AspNetCore|CSharp|Data|EntityFrameworkCore|Extensions|Identity|VisualBasic|Win32))(?:\.|$)/;

export function extractCSharpImports(n, specs, aliases) {
    if (n.type !== "using_directive") return;
    const ne = firstBreadthDesc(n, "name_equals");
    const aliasNode = n.childForFieldName?.("name") ?? (ne ? firstBreadthDesc(ne, "identifier") : null);
    const aliasId = aliasNode?.text?.trim() ?? null;
    let targetNode = null;
    for (let i = 0; i < (n.namedChildCount ?? 0); i++) {
        const ch = n.namedChild(i);
        if (!ch || ch.type === "name_equals") continue;
        if (aliasNode && ch.startIndex === aliasNode.startIndex && ch.endIndex === aliasNode.endIndex) continue;
        if (ch.type === "qualified_name" || ch.type === "identifier") { targetNode = ch; break; }
    }
    const ns = targetNode?.text?.trim() ?? null;
    if (ns && !CS_BCL_NS_RE.test(ns)) {
        specs.push(ns);
        if (aliasId && aliases) aliases.set(aliasId, ns);
    }
}

function csTypeInfo(node) {
    if (!node) return null;
    if (node.type === "identifier") return node.text === "var" ? null : { type: node.text, typeArgs: null };
    if (node.type === "qualified_name") return csTypeInfo(node.childForFieldName?.("name"));
    if (node.type === "nullable_type") return csTypeInfo(node.namedChild?.(0));
    if (node.type !== "generic_name") return null;
    const base = node.namedChildren.find((c) => c.type === "identifier")?.text;
    if (!base) return null;
    const ta = node.namedChildren.find((c) => c.type === "type_argument_list");
    const typeArgs = ta ? ta.namedChildren.map((c) => csTypeInfo(c)?.type).filter(Boolean) : null;
    return { type: base, typeArgs: typeArgs?.length ? typeArgs : null };
}

function csEnclosingClass(node) {
    for (let cur = node?.parent; cur; cur = cur.parent) {
        if (CS_TYPE_DECLS.has(cur.type)) return cur.childForFieldName?.("name")?.text?.trim() ?? null;
    }
    return null;
}

export function createCSharpExtractorContext(root) {
    const typeParamsByType = new Map(), fnReturns = new Map(), fnBindingsCache = new WeakMap();
    walkBreadth(root, (n) => {
        if (CS_TYPE_DECLS.has(n.type)) {
            const name = n.childForFieldName?.("name")?.text, tpl = n.namedChildren.find((c) => c.type === "type_parameter_list");
            const tps = name && tpl ? tpl.namedChildren.filter((c) => c.type === "type_parameter").map((tp) => tp.childForFieldName?.("name")?.text ?? tp.namedChildren.find((c) => c.type === "identifier")?.text).filter(Boolean) : [];
            if (tps.length) typeParamsByType.set(name, tps);
        } else if (n.type === "method_declaration") {
            const name = n.childForFieldName?.("name")?.text, retInfo = csTypeInfo(n.childForFieldName?.("returns")), owner = csEnclosingClass(n);
            if (name && retInfo?.type) fnReturns.set(owner ? `${owner}.${name}` : name, retInfo);
        }
    });
    return { typeParamsByType, fnReturns, fnBindingsCache };
}

function collectCSharpFnBindings(fnNode) {
    const vars = new Map(), owner = csEnclosingClass(fnNode);
    if (owner) vars.set("this", { type: owner, typeArgs: null });
    walkBreadth(fnNode, (n) => {
        if ((n.type === "method_declaration" || n.type === "constructor_declaration") && n !== fnNode) return false;
        if (n.type === "parameter") {
            const ti = csTypeInfo(n.childForFieldName?.("type")), id = n.childForFieldName?.("name")?.text;
            if (id && ti?.type) vars.set(id, ti);
        } else if (n.type === "local_declaration_statement") {
            const vd = n.namedChildren.find((c) => c.type === "variable_declaration"), declType = csTypeInfo(vd?.childForFieldName?.("type"));
            for (const dec of vd?.namedChildren ?? []) {
                if (dec?.type !== "variable_declarator") continue;
                const vname = dec.childForFieldName?.("name")?.text ?? dec.namedChildren.find((c) => c.type === "identifier")?.text;
                const init = dec.namedChildren.find((c) => c.type === "object_creation_expression" || c.type === "invocation_expression");
                const info = declType ?? (init?.type === "object_creation_expression" ? csTypeInfo(init.childForFieldName?.("type")) : null);
                if (vname && info?.type) vars.set(vname, info);
            }
        }
    });
    return vars;
}

const getBindings = (node, ctx) => resolveBreadthNodeBindings(node, ctx, "method_declaration", "constructor_declaration", collectCSharpFnBindings);

function resolveIdentTarget(ident, nameNode, ctx, importAliases, isChain) {
    if (ident === "this" || ident === "base") { const cls = csEnclosingClass(nameNode); return cls ? { type: cls } : null; }
    const b = getBindings(nameNode, ctx)?.get(ident);
    if (b?.type) return b;
    if (/^[A-Z]/.test(ident)) return { type: ident, viaAlias: !isChain ? importAliases?.get?.(ident) : undefined };
    return null;
}

function unwindCSharpCallChain(recv, nameNode, ctx) {
    const chain = [];
    let cur = recv;
    for (let d = 0; cur?.type === "invocation_expression" && d < 8; d++) {
        const fn = cur.childForFieldName?.("function");
        if (fn?.type === "member_access_expression") {
            const m = fn.childForFieldName?.("name")?.text;
            if (!m) return null;
            chain.unshift(m);
            cur = fn.childForFieldName?.("expression");
        } else if (fn?.type === "identifier") return { factoryName: fn.text, chain };
        else return null;
    }
    if (cur?.type !== "identifier" || !chain.length) return null;
    const t = resolveIdentTarget(cur.text, nameNode, ctx, null, true);
    return t?.type ? { recvType: t.type, ...(t.typeArgs ? { typeArgs: t.typeArgs } : {}), chain } : null;
}

export function createCSharpCallResolver(ctx, importAliases) {
    return (nameNode) => {
        const parent = nameNode.parent;
        if (!parent) return null;
        for (let c = parent, d = 0; c && d < 3; c = c.parent, d++) if (c.type === "object_creation_expression") return { kinds: ["class", "struct"] };
        if (parent.type === "member_access_expression") {
            const expr = parent.childForFieldName?.("expression");
            if (expr?.type === "invocation_expression") {
                const rc = unwindCSharpCallChain(expr, nameNode, ctx);
                return rc ? { viaMember: true, recvChain: rc } : { viaMember: true };
            }
            if (expr?.type === "identifier") {
                const t = resolveIdentTarget(expr.text, nameNode, ctx, importAliases, false);
                if (t?.type) return { viaMember: true, recvType: t.type, ...(t.typeArgs ? { recvTypeArgs: t.typeArgs } : {}), ...(t.viaAlias ? { viaAlias: t.viaAlias } : {}) };
            }
            return { viaMember: true };
        }
        if (parent.type === "invocation_expression") {
            const cls = csEnclosingClass(nameNode);
            if (cls) return { viaMember: true, recvType: cls, implicitSelf: true };
        }
        return null;
    };
}

export function extractCSharpExtras(root, rel, defs, rawEdges) {
    walkBreadth(root, (n) => {
        if (n.type === "base_list") {
            for (const ch of n.namedChildren) {
                const id = csTypeInfo(ch)?.type ?? null;
                pushHeritageEdge(defs, rawEdges, rel, n, "extends", id);
            }
        } else if (n.type === "attribute") {
            const nn = n.childForFieldName?.("name") ?? n.namedChild?.(0);
            const attrName = (csTypeInfo(nn)?.type ?? nn?.text)?.trim();
            const targetDef = attrName && attrName !== "AttributeUsage" ? enclosingContainerDef(defs, n.parent?.parent?.startIndex ?? n.startIndex) : null;
            if (targetDef) {
                rawEdges.push({ source: targetDef.id, relation: "references", file: rel, name: attrName, ...(attrName.endsWith("Attribute") ? {} : { altName: `${attrName}Attribute` }), line: n.startPosition.row + 1 });
            }
        }
    });
}
