/**
 * Shared AST traversal, scope-tracking, type-param, receiver-chain, and spec-builder
 * helpers reused across depth-tier language extractors.
 */
import {
    buildRecvChainFromExpr,
    extractNavigationCalleeName,
    extractNavigationChain,
    headerEndBeforeAssignOrBrace,
    withSite,
} from "./core.js";
import { mintId } from "../../util/id.js";

export const findChild = (node, ...types) => (node?.namedChildCount ? (node.namedChildren.find((c) => types.includes(c.type)) ?? null) : null);
export const findLastChild = (node, type) => node?.namedChildren?.findLast((c) => c.type === type) ?? null;
export const childText = (node, ...types) => findChild(node, ...types)?.text ?? null;
export const lastChildText = (node, type) => findLastChild(node, type)?.text ?? null;
export const bodyStartOrEnd = (node) => node.childForFieldName("body")?.startIndex ?? node.endIndex;
export const headerEndBefore = (node, ...types) => findChild(node, ...types)?.startIndex ?? node.endIndex;
export const pushEdge = (edges, edge, site) => edges.push(withSite(edge, site));
export const emitImportEdge = (spec, node, ctx, edges) => {
    if (spec) pushEdge(edges, { source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, node);
};

export function walkAst(node, visit) {
    if (!node || visit(node) === false) return;
    if (node.namedChildCount > 0) {
        for (const c of node.namedChildren) walkAst(c, visit);
    }
}

export function collectImports(root, types, onNode) {
    const out = new Map();
    const match = Array.isArray(types) ? (t) => types.includes(t) : (t) => t === types;
    walkAst(root, (node) => {
        if (!match(node.type)) return;
        onNode(node, out);
        return false;
    });
    return out;
}

export function collectScopedExtras(root, initState, hooks) {
    const state = { varTypeArgs: new Map(), varRecvChains: new Map(), ...initState };
    const visit = (node, scopePath, enclosingClass) => {
        const ov = hooks.onNode(node, scopePath, enclosingClass, state);
        let nextScope = ov ? ov.nextScope : scopePath;
        let nextCls = ov ? ov.nextCls : enclosingClass;
        if (!ov && hooks.defName) {
            const dn = hooks.defName(node);
            if (dn) nextScope = scopePath ? `${scopePath}.${dn}` : dn;
            if (hooks.isClass?.(node)) nextCls = dn ?? enclosingClass;
        }
        if (node.namedChildCount > 0) {
            for (const c of node.namedChildren) visit(c, nextScope, nextCls);
        }
    };
    visit(root, "", null);
    return state;
}

export function recordRecvChain(expr, scopePath, varName, enclosingClass, ctx, state, spec) {
    const ch = buildRecvChainFromExpr(expr, {
        ...ctx,
        scope: scopePath ? scopePath.split(".") : [],
        ...(enclosingClass !== undefined ? { enclosingClass } : {}),
        ...state,
    }, spec);
    if (ch) state.varRecvChains.set(`${scopePath}|${varName}`, ch);
}

export function setTypeArgs(map, scope, name, args, fieldScope = null, prefixes = null) {
    if (!name || !args?.length) return;
    map.set(`${scope}|${name}`, args);
    if (fieldScope && prefixes) {
        for (const p of prefixes) map.set(`${fieldScope}|${p}.${name}`, args);
    }
}

export function collectImportAliases(importedSymbols, skipNamespace = false) {
    const aliases = new Map();
    for (const [local, imp] of importedSymbols) {
        if ((!skipNamespace || !imp.isNamespace) && imp.name && local !== imp.name) aliases.set(local, imp.name);
    }
    return aliases;
}

export function parseUserType(typeNode, cfg) {
    if (!typeNode) return null;
    if (cfg.wrappers.includes(typeNode.type)) return parseUserType(findChild(typeNode, ...cfg.innerTypes), cfg);
    if (!cfg.targetTypes.includes(typeNode.type)) return null;
    const target = (cfg.subTarget ? findLastChild(typeNode, cfg.subTarget) : null) ?? typeNode;
    const raw = lastChildText(target, "type_identifier");
    if (!raw) return null;
    const typeArgs = (findChild(target, "type_arguments")?.namedChildren ?? [])
        .map((arg) => parseUserType(arg, cfg)?.typeName)
        .filter(Boolean);
    return { typeName: cfg.aliases?.get(raw) ?? raw, typeArgs };
}

export function typeParamExtras(node, desc, typeKinds, { field, containerType, paramType, idType, allIds = false }) {
    if (!typeKinds.has(desc.kind)) return {};
    const tp = (field ? node.childForFieldName(field) : null) ?? (containerType ? findChild(node, containerType) : null);
    if (!tp) return {};
    const typeParams = [];
    for (const p of tp.namedChildren ?? []) {
        if (p.type !== paramType) continue;
        if (allIds) typeParams.push(...p.namedChildren.filter((c) => c.type === idType).map((c) => c.text));
        else {
            const id = childText(p, idType);
            if (id) typeParams.push(id);
        }
    }
    return typeParams.length > 0 ? { typeParams } : {};
}

export function describeProp(name, node, ctx, typeKinds, requireClass = false) {
    if (!name) return null;
    const headerEnd = headerEndBeforeAssignOrBrace(node);
    if (typeKinds.has(ctx.enclosingKind ?? "file") && (!requireClass || ctx.enclosingClass))
        return { name, kind: "field", headerEnd, hashNode: node, owner: ctx.enclosingClass };
    return ctx.enclosingKind === null ? { name, kind: "variable", headerEnd, hashNode: node } : null;
}

export function memberChain(node, cfg, depth = 0) {
    if (!node || depth > 4) return undefined;
    const base = cfg.leaf(node);
    if (base !== undefined) return base;
    if (node.type !== cfg.memberType) return undefined;
    const inner = memberChain(node.childForFieldName(cfg.objField), cfg, depth + 1);
    const prop = (node.childForFieldName(cfg.propField) ?? (cfg.fallbackLast ? node.namedChildren.at(-1) : null))?.text;
    return inner && prop ? `${inner}.${prop}` : (cfg.partial ? (prop ?? inner) : undefined);
}

export function memberCallee(nameNode, objNode, receiver, ctx, spec, markSuper = false) {
    if (receiver) {
        return {
            name: nameNode.text, viaMember: true, receiver, siteNode: nameNode,
            ...(markSuper && receiver === "super" ? { isSuper: true } : {}),
        };
    }
    const recvChain = objNode ? buildRecvChainFromExpr(objNode, ctx, spec) : null;
    return { name: nameNode.text, viaMember: true, recvChain: recvChain ?? undefined, siteNode: nameNode };
}

export function unwrapCallChain(expr, { callType, memberType, objField, propField, fallbackLast = false, skipMember = null }) {
    const fn = expr?.type === callType ? expr.childForFieldName("function") : null;
    if (!fn) return null;
    if (fn.type === "identifier") return { name: fn.text, viaMember: false };
    if (fn.type !== memberType || skipMember?.(fn)) return null;
    const prop = fn.childForFieldName(propField) ?? (fallbackLast ? fn.namedChildren.at(-1) : null);
    const obj = fn.childForFieldName(objField);
    return prop && obj ? { name: prop.text, viaMember: true, receiverExpr: obj } : null;
}

function unwrapNavWrappers(expr, unwrap) {
    let cur = expr;
    while (unwrap && cur && (cur.type === "try_expression" || cur.type === "await_expression")) cur = cur.namedChildren[0];
    return cur;
}

export function pushSyntheticNode(out, edges, minted, ctx, opts) {
    const id = mintId(`${ctx.rel}#${[...ctx.scope, opts.name].join(".")}`, minted);
    out.push({
        id, name: opts.name, kind: opts.kind, path: ctx.rel,
        span: `L${opts.node.startPosition.row + 1}-L${(opts.endRow ?? opts.node.endPosition.row) + 1}`,
        signature: opts.signature, exported: opts.exported, origin: "ast",
        body_hash: opts.bodyHash, body_text: opts.bodyText, summary_state: "pending",
        summary: opts.summary ?? null, crux: null, ...(opts.owner ? { owner: opts.owner } : {}),
    });
    pushEdge(edges, { source: opts.parentId ?? ctx.parentId, relation: "contains", targetId: id, file: ctx.rel }, opts.node);
    return id;
}

export function buildSpec({ kinds = {}, callTypes, typeKinds, importTypes, importSpec, memberCfg, typeParamOpts, nav, ...rest }) {
    const typeSet = typeKinds instanceof Set ? typeKinds : new Set(typeKinds ?? []);
    const spec = {
        kinds,
        callTypes: new Set(callTypes),
        isTypeDecl: (kind) => typeSet.has(kind),
        collectImportedSymbols: () => new Map(),
        ...(importTypes ? { isImport: Array.isArray(importTypes) ? (n) => importTypes.includes(n.type) : (n) => n.type === importTypes } : {}),
        ...(importSpec ? { emitImportEdges: (node, ctx, edges) => emitImportEdge(importSpec(node), node, ctx, edges) } : {}),
        ...(memberCfg ? { receiverExprName: (expr) => memberChain(expr, memberCfg) ?? null } : {}),
        ...(typeParamOpts ? { collectNodeExtras: (node, desc) => typeParamExtras(node, desc, typeSet, typeParamOpts) } : {}),
        ...rest,
    };
    if (nav) {
        spec.calleeName = (node, ctx) => extractNavigationCalleeName(node, ctx, spec, nav);
        spec.receiverExprName = (expr) => extractNavigationChain(expr, nav.selfNodeType, nav.selfName) ?? null;
        spec.unwrapChainExpr = (expr) => {
            const cur = unwrapNavWrappers(expr, nav.unwrapWrappers);
            if (cur?.type !== "call_expression") return null;
            const target = unwrapNavWrappers(cur.namedChildren[0], nav.unwrapWrappers);
            if (target?.type === "simple_identifier") return { name: target.text, viaMember: false };
            if (target?.type !== "navigation_expression") return null;
            const suf = findChild(findChild(target, "navigation_suffix"), "simple_identifier");
            return suf && target.namedChildren[0] ? { name: suf.text, viaMember: true, receiverExpr: target.namedChildren[0] } : null;
        };
        spec.unwrapCtorExpr = (expr, ctx) => {
            const target = unwrapNavWrappers(expr, nav.unwrapWrappers)?.type === "call_expression" ? unwrapNavWrappers(expr, nav.unwrapWrappers).namedChildren[0] : null;
            if (target?.type !== "simple_identifier" || !/^[A-Z]/.test(target.text)) return null;
            const imp = nav.useImports ? ctx.importedSymbols.get(target.text) : null;
            return { typeName: imp ? imp.name : target.text, typeArgs: [] };
        };
    }
    return spec;
}
