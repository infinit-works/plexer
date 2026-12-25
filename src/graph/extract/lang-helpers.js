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

export const MAX_AST_DEPTH = 256;
export const MAX_MEMBER_CHAIN_DEPTH = 10;

export function findChild(node, ...types) {
    if (!node?.namedChildCount) return null;
    for (let i = 0; i < node.namedChildCount; i++) {
        const c = node.namedChild(i);
        if (c && types.includes(c.type)) return c;
    }
    return null;
}
export function findLastChild(node, type) {
    for (let i = (node?.namedChildCount ?? 0) - 1; i >= 0; i--) {
        const c = node.namedChild(i);
        if (c?.type === type) return c;
    }
    return null;
}
export const childText = (node, ...types) => findChild(node, ...types)?.text ?? null;
export const lastChildText = (node, type) => findLastChild(node, type)?.text ?? null;

/** Shared Kotlin lexical scope/owner segment helper (keeps `bindings.js` and `kotlin.js` in sync). */
export function kotlinScopeSegment(node) {
    const t = node?.type;
    if (t === "class_declaration" || t === "object_declaration" || t === "type_alias") return childText(node, "type_identifier");
    if (t === "companion_object") return childText(node, "type_identifier") ?? "Companion";
    if (t === "secondary_constructor") return "constructor";
    if (t === "function_declaration") {
        const name = childText(node, "simple_identifier");
        if (!name) return null;
        let fnIdx = -1;
        for (let i = 0; i < (node.namedChildCount ?? 0); i++) {
            if (node.namedChild(i)?.type === "simple_identifier") { fnIdx = i; break; }
        }
        let recvNode = null;
        for (let i = 0; i < fnIdx; i++) {
            const c = node.namedChild(i);
            if (c && (c.type === "user_type" || c.type === "nullable_type")) { recvNode = c; break; }
        }
        const recvType = recvNode ? (lastChildText(recvNode, "type_identifier") ?? lastChildText(findChild(recvNode, "user_type"), "type_identifier")) : null;
        return recvType ? `${recvType}.${name}` : name;
    }
    return null;
}

/** Shared Kotlin/Swift receiver/type extraction helper. */
export function swiftScopeSegment(node) {
    const t = node?.type;
    if (t === "class_declaration") {
        return node.children.some((c) => c.type === "extension")
            ? lastChildText(findChild(node, "user_type"), "type_identifier")
            : childText(node, "type_identifier");
    }
    if (t === "protocol_declaration") return childText(node, "type_identifier");
    if (t === "function_declaration" || t === "protocol_function_declaration") return childText(node, "simple_identifier");
    return t === "init_declaration" && node.parent?.parent ? swiftScopeSegment(node.parent.parent) : null;
}

/** Shared TS/JS lexical scope segment helper (used by both `bindings.js` and `ts-js.js`). */
export function tsScopeSegment(node, fnValueTypes, defTypes, moduleExportDefTypes) {
    const t = node?.type;
    if (node?.parent?.type === "export_statement" && !node.childForFieldName?.("name") && node.parent.children?.some((c) => c.type === "default") &&
        (fnValueTypes.has(t) || t === "function_declaration" || t === "generator_function_declaration" || t === "class" || t === "class_declaration" || t === "abstract_class_declaration")) {
        return "default";
    }
    if (defTypes.has(t)) return node.childForFieldName?.("name")?.text ?? null;
    if (t === "variable_declarator" || t === "public_field_definition") {
        const val = node.childForFieldName?.("value");
        if (!val) return null;
        if (fnValueTypes.has(val.type)) return node.childForFieldName?.("name")?.text ?? null;
        if (val.type === "call_expression") {
            const fn = val.childForFieldName?.("function");
            const fnName = fn?.type === "identifier" ? fn.text : fn?.type === "member_expression" ? fn.childForFieldName?.("property")?.text : null;
            if (fnName === "memo" || fnName === "forwardRef") return node.childForFieldName?.("name")?.text ?? null;
        }
        return null;
    }
    if (t !== "assignment_expression") return null;
    const left = node.childForFieldName?.("left");
    const right = node.childForFieldName?.("right");
    if (left?.type !== "member_expression" || !right) return null;
    if (left.text === "module.exports" && moduleExportDefTypes.has(right.type)) return right.childForFieldName?.("name")?.text ?? "default";
    if (!fnValueTypes.has(right.type)) return null;
    const prop = left.childForFieldName?.("property")?.text;
    if (!prop || prop === "exports" || !/^[A-Za-z_$][\w$]*$/.test(prop)) return null;
    const objText = left.childForFieldName?.("object")?.text;
    const rawOwner = objText && objText !== "exports" && objText !== "module.exports" && objText !== "this"
        ? objText.replace(/^(?:module\.)?exports\./, "").replace(/\.prototype$/, "") : null;
    const owner = rawOwner && rawOwner !== "exports" && rawOwner !== "module" ? rawOwner : null;
    return owner && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(owner) ? `${owner}.${prop}` : prop;
}

/** Shared helper returning normalized type metadata `{ type, typeArgs }`. */
export const typeInfo = (type, typeArgs = null) => (type ? { type, typeArgs: typeArgs?.length ? typeArgs : null } : null);

/** Shared bounded member-chain unwinder for AST extractors. */
export function unwindBreadthCallChain(node, cfg, depth = 0) {
    if (!node || depth > MAX_MEMBER_CHAIN_DEPTH) return undefined;
    const base = cfg.leaf(node);
    if (base !== undefined) return base;
    if (node.type !== cfg.memberType) return undefined;
    const inner = unwindBreadthCallChain(node.childForFieldName(cfg.objField), cfg, depth + 1);
    const prop = (node.childForFieldName(cfg.propField) ?? (cfg.fallbackLast ? node.namedChild(node.namedChildCount - 1) : null))?.text;
    return inner && prop ? `${inner}.${prop}` : (cfg.partial ? (prop ?? inner) : undefined);
}
export const bodyStartOrEnd = (node) => node.childForFieldName("body")?.startIndex ?? node.endIndex;
export const headerEndBefore = (node, ...types) => findChild(node, ...types)?.startIndex ?? node.endIndex;
export const pushEdge = (edges, edge, site) => edges.push(withSite(edge, site));
export const emitImportEdge = (spec, node, ctx, edges) => {
    if (spec) pushEdge(edges, { source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, node);
};

export function walkAst(node, visit, depth = 0) {
    if (!node || depth > MAX_AST_DEPTH || visit(node) === false) return;
    const count = node.namedChildCount ?? 0;
    for (let i = 0; i < count; i++) walkAst(node.namedChild(i), visit, depth + 1);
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
    const visit = (node, scopePath, enclosingClass, depth) => {
        if (!node || depth > MAX_AST_DEPTH) return;
        const ov = hooks.onNode(node, scopePath, enclosingClass, state);
        let nextScope = ov ? ov.nextScope : scopePath;
        let nextCls = ov ? ov.nextCls : enclosingClass;
        if (!ov && hooks.defName) {
            const dn = hooks.defName(node);
            if (dn) nextScope = scopePath ? `${scopePath}.${dn}` : dn;
            if (hooks.isClass?.(node)) nextCls = dn ?? enclosingClass;
        }
        const count = node.namedChildCount ?? 0;
        for (let i = 0; i < count; i++) visit(node.namedChild(i), nextScope, nextCls, depth + 1);
    };
    visit(root, "", null, 0);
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
    return unwindBreadthCallChain(node, cfg, depth);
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
        body_hash: opts.bodyHash, summary_state: "pending",
        summary: opts.summary ?? null, crux: null, ...(opts.owner ? { owner: opts.owner } : {}),
    });
    ctx.definitions?.add(id, opts.node, opts.nameNode);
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
            const unwrapped = unwrapNavWrappers(expr, nav.unwrapWrappers);
            const target = unwrapped?.type === "call_expression" ? unwrapped.namedChild(0) : null;
            if (target?.type !== "simple_identifier" || !/^[A-Z]/.test(target.text)) return null;
            const imp = nav.useImports ? ctx.importedSymbols.get(target.text) : null;
            return { typeName: imp ? imp.name : target.text, typeArgs: [] };
        };
    }
    return spec;
}
