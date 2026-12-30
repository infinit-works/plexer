import {
    extractAccessChain,
    extractLuauAssignmentVars,
    extractRequireSpec,
    findFnReturnTypeNode,
    unwrapExpr,
    unwrapFunctionDef,
} from "./ast-utils.js";
import { LUAU_CONSTRUCTOR_NAMES, LUAU_PRIMITIVE_TYPES } from "./normalize.js";

const LUAU_UNWRAPPED_TYPE_KINDS = new Set(["parenthesized_type", "optional_type", "generic_type"]);

function resolveLuauTypeNode(node, luauCtx, seen = new Set()) {
    if (!node) return null;
    if (LUAU_UNWRAPPED_TYPE_KINDS.has(node.type))
        return node.namedChild(0) ? resolveLuauTypeNode(node.namedChild(0), luauCtx, seen) : null;
    if (node.type === "builtin_type")
        return LUAU_PRIMITIVE_TYPES.has(node.text) ? { isUntypedOrPrimitive: true } : null;
    if (node.type === "object_type" || node.type === "function_type") return { isUntypedOrPrimitive: true };
    if (node.type === "union_type" || node.type === "intersection_type") {
        let found = null;
        for (let i = 0; i < node.namedChildCount; i++) {
            const ch = node.namedChild(i);
            if (ch?.type === "builtin_type" && ch.text === "nil") continue;
            const res = resolveLuauTypeNode(ch, luauCtx, seen);
            if (!res) continue;
            if (res.isUntypedOrPrimitive && node.type === "union_type") return res;
            found ??= res;
        }
        return found;
    }
    if (node.type === "field_type") {
        const mod = node.namedChild(0),
            tname = node.namedChild(1);
        if (mod?.type !== "identifier" || tname?.type !== "identifier") return null;
        const b = luauCtx.reqBindings.get(mod.text);
        if (b) return { spec: b.spec, barrel: b.barrel, chain: [...(b.chain ?? []), tname.text], typeName: tname.text };
        return luauCtx.isBarrelTarget(mod.text) ? { barrel: true, chain: [tname.text], typeName: tname.text } : null;
    }
    if (node.type !== "identifier") return null;
    const name = node.text;
    if (LUAU_PRIMITIVE_TYPES.has(name) || name.startsWith("__plx_typeof_")) return { isUntypedOrPrimitive: true };
    if (seen.has(name)) return null;
    seen.add(name);
    if (luauCtx.typeAliases.has(name)) return luauCtx.typeAliases.get(name);
    const b = luauCtx.reqBindings.get(name);
    if (b) return { spec: b.spec, barrel: b.barrel, chain: [...(b.chain ?? [])] };
    return luauCtx.localTables.has(name) || luauCtx.isPrimaryTable(name) ? { sameFileClass: name } : null;
}

function inferLuauFnReturnTarget(fnNode, luauCtx) {
    const retType = findFnReturnTypeNode(fnNode);
    const typed = retType ? resolveLuauTypeNode(retType, luauCtx) : null;
    const block = fnNode.childForFieldName("body") ?? fnNode.namedChildren?.find((c) => c.type === "block");
    if (!block) return typed;
    const fnScope = pushFunctionScopeTypes(fnNode, luauCtx, new Map());
    const scanBlock = (node) => {
        if (!node) return null;
        if (node.type === "function_declaration" || node.type === "function_definition") return null;
        if (node.type === "assignment_statement") recordAssignmentScopeTypes(node, luauCtx, fnScope);
        else if (node.type === "return_statement") {
            const resolved = inferExprModuleTarget(node.namedChild(0)?.namedChild(0), luauCtx, fnScope);
            if (resolved && !resolved.isUntypedOrPrimitive) return resolved;
        }
        for (let i = 0; i < node.namedChildCount; i++) {
            const hit = scanBlock(node.namedChild(i));
            if (hit) return hit;
        }
        return null;
    };
    const bodyTarget = scanBlock(block);
    // A concrete same-file metatable/class constructor takes precedence over an imported interface return type.
    if (bodyTarget?.sameFileClass) return bodyTarget;
    if (typed && !typed.isUntypedOrPrimitive) return typed;
    return bodyTarget ?? typed;
}

function attachFnReturnTarget(fnNode, keyChain, spanStartNode, bySpanStart, nodeById, luauCtx) {
    const resolved = inferLuauFnReturnTarget(fnNode, luauCtx);
    if (!resolved) return;
    if (keyChain?.length) {
        luauCtx.fnReturnInfo.set(keyChain.join("."), resolved);
        if (keyChain.length >= 2 && luauCtx.isPrimaryTable(keyChain[0]))
            luauCtx.fnReturnInfo.set(keyChain.slice(1).join("."), resolved);
    }
    if (!resolved.isUntypedOrPrimitive) {
        const id =
            bySpanStart.get(spanStartNode.startIndex) ??
            bySpanStart.get(spanStartNode.parent?.startIndex) ??
            bySpanStart.get(fnNode.startIndex);
        const nodeObj = id ? nodeById.get(id) : null;
        if (nodeObj) {
            nodeObj.returnTarget = {
                ...(resolved.spec ? { spec: resolved.spec } : {}),
                ...(resolved.barrel ? { barrel: true } : {}),
                ...(resolved.chain?.length ? { chain: resolved.chain } : {}),
                ...(resolved.sameFileClass ? { sameFileClass: resolved.sameFileClass } : {}),
            };
        }
    }
}

export function collectTypeAliasesAndFnReturns(rootNode, luauCtx) {
    const bySpanStart = new Map(luauCtx.defs.map((d) => [d.startIndex, d.id]));
    const nodeById = new Map(luauCtx.nodes.map((n) => [n.id, n]));
    const visit = (n) => {
        if (n.type === "type_definition") {
            const nameNode = n.childForFieldName("name") ?? n.namedChild(0);
            const typeName = nameNode?.type === "generic_type" ? nameNode.namedChild(0)?.text : nameNode?.text;
            const rhs = n.namedChild(n.namedChildCount - 1);
            const resolved = typeName && rhs && rhs.id !== nameNode?.id ? resolveLuauTypeNode(rhs, luauCtx) : null;
            if (resolved) {
                const isSameFileTbl =
                    resolved.isUntypedOrPrimitive &&
                    (luauCtx.localTables.has(typeName) || luauCtx.isPrimaryTable(typeName));
                const effective = isSameFileTbl ? { sameFileClass: typeName } : resolved;
                luauCtx.typeAliases.set(typeName, effective);
                if (
                    !effective.isUntypedOrPrimitive &&
                    (effective.spec || effective.barrel) &&
                    n.text.trimStart().startsWith("export ")
                ) {
                    luauCtx.typeExports[typeName] = {
                        ...(effective.spec ? { spec: effective.spec } : {}),
                        ...(effective.barrel ? { barrel: true } : {}),
                        ...(effective.chain?.length ? { chain: effective.chain } : {}),
                    };
                }
            }
        } else if (n.type === "function_declaration") {
            const chain = extractAccessChain(n.childForFieldName("name"));
            attachFnReturnTarget(n, chain, n, bySpanStart, nodeById, luauCtx);
        } else if (n.type === "assignment_statement") {
            const vars = n.namedChild(0),
                exprs = n.namedChild(1);
            const lhs = vars?.type === "variable_list" ? vars.namedChild(0) : null;
            const fnDef = exprs?.type === "expression_list" ? unwrapFunctionDef(exprs.namedChild(0)) : null;
            if (lhs && fnDef) attachFnReturnTarget(fnDef, extractAccessChain(lhs), n, bySpanStart, nodeById, luauCtx);
        } else if (n.type === "return_statement" && n.parent?.type === "chunk") {
            const val = unwrapExpr(n.namedChild(0)?.namedChild(0));
            if (val?.type === "function_definition")
                attachFnReturnTarget(val, [luauCtx.stem], val, bySpanStart, nodeById, luauCtx);
        }
        for (let i = 0; i < n.namedChildCount; i++) visit(n.namedChild(i));
    };
    visit(rootNode);
}

function pushFunctionScopeTypes(fnNode, luauCtx, parentScope) {
    const scope = new Map(parentScope);
    const params = fnNode.childForFieldName("parameters") ?? fnNode.namedChildren?.find((c) => c.type === "parameters");
    for (let i = 0; i < (params?.namedChildCount ?? 0); i++) {
        const p = params.namedChild(i);
        if (p?.type !== "parameter") continue;
        const nm = p.childForFieldName("name") ?? p.namedChildren?.find((c) => c.type === "identifier");
        if (!nm?.text) continue;
        const resolved = p.namedChildCount >= 2 ? resolveLuauTypeNode(p.namedChild(1), luauCtx) : null;
        if (resolved) scope.set(nm.text, resolved);
        else scope.delete(nm.text);
    }
    return scope;
}

function inferCallModuleTarget(callNode, luauCtx, scopeTypes) {
    const reqSpec = extractRequireSpec(callNode, luauCtx.instancePaths, luauCtx.isBarrelTarget);
    if (reqSpec) return { spec: reqSpec, chain: [] };
    const callee = callNode.childForFieldName("name"),
        unw = unwrapExpr(callee);
    if (!unw) return null;
    if (unw.type === "identifier") {
        if (unw.text === "setmetatable") {
            let mt = unwrapExpr(callNode.childForFieldName("arguments")?.namedChild(1));
            if (mt?.type === "table_constructor") {
                for (let i = 0; i < mt.namedChildCount; i++) {
                    const f = mt.namedChild(i);
                    if (f?.type === "field" && f.childForFieldName("name")?.text === "__index") {
                        mt = unwrapExpr(f.childForFieldName("value"));
                        break;
                    }
                }
            }
            if (!mt) return null;
            if (mt.type === "identifier" && luauCtx.metatableIndex?.has(mt.text)) {
                const targetName = luauCtx.metatableIndex.get(mt.text);
                return (
                    scopeTypes?.get(targetName) ??
                    luauCtx.reqBindings.get(targetName) ??
                    (luauCtx.isPrimaryTable(targetName) || luauCtx.localTables.has(targetName)
                        ? { sameFileClass: targetName }
                        : null)
                );
            }
            return (
                inferExprModuleTarget(mt, luauCtx, scopeTypes) ??
                (mt.type === "identifier" && (luauCtx.isPrimaryTable(mt.text) || luauCtx.localTables.has(mt.text))
                    ? { sameFileClass: mt.text }
                    : null)
            );
        }
        if (luauCtx.fnReturnInfo.has(unw.text)) return luauCtx.fnReturnInfo.get(unw.text);
        const b = scopeTypes?.get(unw.text) ?? luauCtx.reqBindings.get(unw.text);
        if (b && !b.isUntypedOrPrimitive && (b.spec || b.barrel)) {
            return {
                callReturnOf: {
                    spec: b.spec,
                    barrel: b.barrel,
                    chain: [...(b.chain ?? [])],
                    directModuleCall: !b.chain?.length,
                },
            };
        }
        return null;
    }
    if (callee?.type !== "dot_index_expression" && callee?.type !== "method_index_expression") return null;
    const recvNode = callee.childForFieldName("table");
    const methodName = (callee.childForFieldName("field") ?? callee.childForFieldName("method"))?.text;
    if (!recvNode || !methodName) return null;
    const recvTarget = inferExprModuleTarget(recvNode, luauCtx, scopeTypes);
    const chain = extractAccessChain(callee);
    if (!recvTarget || recvTarget.isUntypedOrPrimitive)
        return chain ? (luauCtx.fnReturnInfo.get(chain.join(".")) ?? null) : null;
    if (LUAU_CONSTRUCTOR_NAMES.has(methodName))
        return { ...recvTarget, chainedVia: recvTarget.chainedVia ? [...recvTarget.chainedVia] : undefined };
    if (callee.type === "method_index_expression")
        return { ...recvTarget, chainedVia: [...(recvTarget.chainedVia ?? []), methodName] };
    if (chain && luauCtx.fnReturnInfo.has(chain.join("."))) return luauCtx.fnReturnInfo.get(chain.join("."));
    return recvTarget.spec || recvTarget.barrel
        ? {
              callReturnOf: {
                  spec: recvTarget.spec,
                  barrel: recvTarget.barrel,
                  chain: [...(recvTarget.chain ?? []), methodName],
              },
          }
        : null;
}

function inferExprModuleTarget(rawExpr, luauCtx, scopeTypes) {
    if (!rawExpr) return null;
    if (rawExpr.type === "parenthesized_expression")
        return inferExprModuleTarget(rawExpr.namedChild(0), luauCtx, scopeTypes);
    if (rawExpr.type === "cast_expression") {
        const castT = resolveLuauTypeNode(rawExpr.namedChild(1), luauCtx);
        if (castT && !castT.isUntypedOrPrimitive) return castT;
        return inferExprModuleTarget(rawExpr.namedChild(0), luauCtx, scopeTypes) ?? castT;
    }
    if (rawExpr.type === "binary_expression")
        return (
            inferExprModuleTarget(rawExpr.namedChild(1), luauCtx, scopeTypes) ??
            inferExprModuleTarget(rawExpr.namedChild(0), luauCtx, scopeTypes)
        );
    if (rawExpr.type === "if_expression") {
        for (let i = 1; i < rawExpr.namedChildCount; i++) {
            const hit = inferExprModuleTarget(rawExpr.namedChild(i), luauCtx, scopeTypes);
            if (hit) return hit;
        }
        return null;
    }
    if (rawExpr.type === "identifier")
        return scopeTypes?.get(rawExpr.text) ?? luauCtx.reqBindings.get(rawExpr.text) ?? null;
    if (rawExpr.type === "dot_index_expression") {
        const chain = extractAccessChain(rawExpr);
        if (!chain || chain.length < 2) return null;
        const b = scopeTypes?.get(chain[0]) ?? luauCtx.reqBindings.get(chain[0]);
        if (b && !b.isUntypedOrPrimitive && (b.spec || b.barrel))
            return { spec: b.spec, barrel: b.barrel, chain: [...(b.chain ?? []), ...chain.slice(1)] };
        return luauCtx.isBarrelTarget(chain[0]) ? { barrel: true, chain: chain.slice(1) } : null;
    }
    return rawExpr.type === "function_call" ? inferCallModuleTarget(rawExpr, luauCtx, scopeTypes) : null;
}

function recordAssignmentScopeTypes(stmtNode, luauCtx, scopeTypes) {
    const vars = stmtNode.namedChild(0),
        exprs = stmtNode.namedChild(1);
    if (vars?.type !== "variable_list") return;
    const entries = extractLuauAssignmentVars(vars);
    for (let i = 0; i < entries.length; i++) {
        const { node: lhs, typeNode } = entries[i];
        if (lhs?.type !== "identifier") continue;
        const expT = typeNode ? resolveLuauTypeNode(typeNode, luauCtx) : null;
        const rhs = exprs?.type === "expression_list" ? exprs.namedChild(i) : null;
        const rhsT = rhs ? inferExprModuleTarget(rhs, luauCtx, scopeTypes) : null;
        if (expT && !expT.isUntypedOrPrimitive) scopeTypes.set(lhs.text, expT);
        else if (rhsT && !rhsT.isUntypedOrPrimitive) scopeTypes.set(lhs.text, rhsT);
        else if (expT?.isUntypedOrPrimitive || rhsT?.isUntypedOrPrimitive)
            scopeTypes.set(lhs.text, { isUntypedOrPrimitive: true });
    }
}
