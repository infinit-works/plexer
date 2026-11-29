/**
 * Luau type-annotation, `::` cast, parameter/return type propagation, and fluent chain inference.
 */
import { extractAccessChain, unwrapExpr } from "./ast-utils.js";
import { extractRequireSpec } from "./instance-paths.js";

const UNTYPED_OR_PRIMITIVE_TYPES = new Set([
    "any", "unknown", "never", "nil", "boolean", "number", "string", "thread", "buffer", "vector",
]);

const CONSTRUCTOR_METHOD_NAMES = new Set(["new", "create", "from", "default", "getInstance"]);

const LUAU_UNWRAPPED_TYPE_KINDS = new Set(["parenthesized_type", "optional_type", "generic_type"]);

function resolveLuauUnionOrIntersectionType(rawTypeNode, luauCtx, seen) {
    let found = null;
    for (let i = 0; i < rawTypeNode.namedChildCount; i++) {
        const ch = rawTypeNode.namedChild(i);
        if (ch?.type === "builtin_type" && ch.text === "nil")
            continue;
        const res = resolveLuauTypeNode(ch, luauCtx, seen);
        if (!res)
            continue;
        if (res.isUntypedOrPrimitive && rawTypeNode.type === "union_type")
            return res;
        if (!found)
            found = res;
    }
    return found;
}

function resolveLuauFieldTypeNode(rawTypeNode, luauCtx) {
    const mod = rawTypeNode.namedChild(0);
    const tname = rawTypeNode.namedChild(1);
    if (mod?.type !== "identifier" || tname?.type !== "identifier")
        return null;
    if (luauCtx.reqBindings.has(mod.text)) {
        const b = luauCtx.reqBindings.get(mod.text);
        return { spec: b.spec, barrel: b.barrel, chain: [...(b.chain ?? [])], typeName: tname.text };
    }
    return luauCtx.isBarrelTarget(mod.text) ? { barrel: true, chain: [tname.text], typeName: tname.text } : null;
}

function resolveLuauIdentTypeNode(name, luauCtx, seen) {
    if (UNTYPED_OR_PRIMITIVE_TYPES.has(name))
        return { isUntypedOrPrimitive: true };
    if (seen.has(name))
        return null;
    seen.add(name);
    if (luauCtx.typeAliases.has(name))
        return luauCtx.typeAliases.get(name);
    if (luauCtx.reqBindings.has(name)) {
        const b = luauCtx.reqBindings.get(name);
        return { spec: b.spec, barrel: b.barrel, chain: [...(b.chain ?? [])] };
    }
    return luauCtx.localTables.has(name) || luauCtx.isPrimaryTable(name) ? { sameFileClass: name } : null;
}

/** Resolve a tree-sitter Luau type AST node to a module target or `{ isUntypedOrPrimitive: true }`. */
export function resolveLuauTypeNode(rawTypeNode, luauCtx, seen = new Set()) {
    if (!rawTypeNode)
        return null;
    if (LUAU_UNWRAPPED_TYPE_KINDS.has(rawTypeNode.type))
        return rawTypeNode.namedChild(0) ? resolveLuauTypeNode(rawTypeNode.namedChild(0), luauCtx, seen) : null;
    if (rawTypeNode.type === "builtin_type")
        return UNTYPED_OR_PRIMITIVE_TYPES.has(rawTypeNode.text) ? { isUntypedOrPrimitive: true } : null;
    if (rawTypeNode.type === "union_type" || rawTypeNode.type === "intersection_type")
        return resolveLuauUnionOrIntersectionType(rawTypeNode, luauCtx, seen);
    if (rawTypeNode.type === "field_type")
        return resolveLuauFieldTypeNode(rawTypeNode, luauCtx);
    if (rawTypeNode.type === "identifier")
        return resolveLuauIdentTypeNode(rawTypeNode.text, luauCtx, seen);
    if (rawTypeNode.type === "object_type" || rawTypeNode.type === "function_type")
        return { isUntypedOrPrimitive: true };
    return null;
}

function stampLuauNodeReturnTarget(fnNode, target, bySpanStart, nodeById) {
    if (!target || target.isUntypedOrPrimitive)
        return;
    const id = bySpanStart.get(fnNode.startIndex) ?? bySpanStart.get(fnNode.parent?.startIndex);
    const nodeObj = id ? nodeById.get(id) : null;
    if (!nodeObj)
        return;
    nodeObj.returnTarget = {
        ...(target.spec ? { spec: target.spec } : {}),
        ...(target.barrel ? { barrel: true } : {}),
        ...(target.chain?.length ? { chain: target.chain } : {}),
        ...(target.sameFileClass ? { sameFileClass: target.sameFileClass } : {}),
    };
}

function inferLuauFnReturnTarget(fnNode, luauCtx) {
    const retTypeNode = findReturnTypeNode(fnNode);
    if (retTypeNode)
        return resolveLuauTypeNode(retTypeNode, luauCtx);
    const block = fnNode.childForFieldName("body") ?? fnNode.namedChildren?.find((c) => c.type === "block");
    if (!block)
        return null;
    for (let i = 0; i < block.namedChildCount; i++) {
        const st = block.namedChild(i);
        if (st?.type !== "return_statement")
            continue;
        const resolved = inferExprModuleTarget(st.namedChild(0)?.namedChild(0), luauCtx, null);
        if (resolved)
            return resolved;
    }
    return null;
}

function visitLuauTypeOrFnNode(n, luauCtx, bySpanStart, nodeById) {
    if (n.type === "type_definition") {
        const nameNode = n.childForFieldName("name") ?? n.namedChild(0);
        const typeName = nameNode?.type === "generic_type" ? nameNode.namedChild(0)?.text : nameNode?.text;
        const rhs = n.namedChild(n.namedChildCount - 1);
        if (typeName && rhs && rhs.id !== nameNode?.id) {
            const resolved = resolveLuauTypeNode(rhs, luauCtx);
            if (resolved)
                luauCtx.typeAliases.set(typeName, resolved);
        }
    }
    else if (n.type === "function_declaration") {
        const resolved = inferLuauFnReturnTarget(n, luauCtx);
        const chain = extractAccessChain(n.childForFieldName("name"));
        if (resolved && chain && chain.length >= 1) {
            luauCtx.fnReturnInfo.set(chain.join("."), resolved);
            if (chain.length >= 2 && luauCtx.isPrimaryTable(chain[0]))
                luauCtx.fnReturnInfo.set(chain.slice(1).join("."), resolved);
            stampLuauNodeReturnTarget(n, resolved, bySpanStart, nodeById);
        }
    }
    for (let i = 0; i < n.namedChildCount; i++)
        visitLuauTypeOrFnNode(n.namedChild(i), luauCtx, bySpanStart, nodeById);
}

/** Collect `type Name = ...` aliases and function return type metadata in a pre-pass. */
export function collectTypeAliasesAndFnReturns(rootNode, luauCtx) {
    const bySpanStart = new Map();
    for (const d of luauCtx.defs)
        bySpanStart.set(d.startIndex, d.id);
    const nodeById = new Map(luauCtx.nodes.map((n) => [n.id, n]));
    visitLuauTypeOrFnNode(rootNode, luauCtx, bySpanStart, nodeById);
}

function findReturnTypeNode(fnNode) {
    const params = fnNode.childForFieldName("parameters") ?? fnNode.namedChildren?.find((c) => c.type === "parameters");
    const block = fnNode.childForFieldName("body") ?? fnNode.namedChildren?.find((c) => c.type === "block");
    if (!params || !block)
        return null;
    for (let i = 0; i < fnNode.namedChildCount; i++) {
        const ch = fnNode.namedChild(i);
        if (ch.startIndex > params.endIndex && ch.endIndex <= block.startIndex && ch.type !== "block")
            return ch;
    }
    return null;
}

/** Extract `varName -> typeNode` pairs from a `variable_list` (handles `local a: T1, b: T2`). */
export function extractVariableTypeMap(varListNode) {
    const out = new Map();
    if (!varListNode || varListNode.type !== "variable_list")
        return out;
    for (let i = 0; i < varListNode.namedChildCount; i++) {
        const ch = varListNode.namedChild(i);
        if (ch?.type !== "identifier")
            continue;
        const next = varListNode.namedChild(i + 1);
        if (next && next.type !== "identifier") {
            out.set(ch.text, next);
            i++;
        }
    }
    return out;
}

/** Create a new lexical scope map overlaying `parentScope` with function parameters' types. */
export function pushFunctionScopeTypes(fnNode, luauCtx, parentScope) {
    const scope = new Map(parentScope);
    const params = fnNode.childForFieldName("parameters") ?? fnNode.namedChildren?.find((c) => c.type === "parameters");
    if (!params)
        return scope;
    for (let i = 0; i < params.namedChildCount; i++) {
        const p = params.namedChild(i);
        if (p?.type !== "parameter")
            continue;
        const nameNode = p.childForFieldName("name") ?? p.namedChildren?.find((c) => c.type === "identifier");
        if (!nameNode?.text)
            continue;
        const typeNode = p.namedChildCount >= 2 ? p.namedChild(1) : null;
        if (typeNode) {
            const resolved = resolveLuauTypeNode(typeNode, luauCtx);
            if (resolved)
                scope.set(nameNode.text, resolved);
            else
                scope.delete(nameNode.text);
        }
        else {
            scope.delete(nameNode.text);
        }
    }
    return scope;
}

function inferLuauDotChainTarget(rawExpr, luauCtx) {
    const chain = extractAccessChain(rawExpr);
    if (!chain || chain.length < 2)
        return null;
    if (luauCtx.reqBindings.has(chain[0])) {
        const b = luauCtx.reqBindings.get(chain[0]);
        return { spec: b.spec, barrel: b.barrel, chain: [...(b.chain ?? []), ...chain.slice(1)] };
    }
    return luauCtx.isBarrelTarget(chain[0]) ? { barrel: true, chain: chain.slice(1) } : null;
}

/** Infer module/class/untyped target for an expression (casts, locals, constructors, fluent calls). */
export function inferExprModuleTarget(rawExpr, luauCtx, scopeTypes) {
    if (!rawExpr)
        return null;
    if (rawExpr.type === "parenthesized_expression")
        return inferExprModuleTarget(rawExpr.namedChild(0), luauCtx, scopeTypes);
    if (rawExpr.type === "cast_expression")
        return resolveLuauTypeNode(rawExpr.namedChild(1), luauCtx) ?? inferExprModuleTarget(rawExpr.namedChild(0), luauCtx, scopeTypes);
    if (rawExpr.type === "identifier")
        return scopeTypes?.get(rawExpr.text) ?? (luauCtx.reqBindings.has(rawExpr.text) ? luauCtx.reqBindings.get(rawExpr.text) : null);
    if (rawExpr.type === "dot_index_expression")
        return inferLuauDotChainTarget(rawExpr, luauCtx);
    if (rawExpr.type === "function_call")
        return inferCallModuleTarget(rawExpr, luauCtx, scopeTypes);
    return null;
}

function inferMemberCallModuleTarget(callee, luauCtx, scopeTypes) {
    const recvNode = callee.childForFieldName("table");
    const fldNode = callee.childForFieldName("field") ?? callee.childForFieldName("method");
    const methodName = fldNode?.text;
    if (!recvNode || !methodName)
        return null;
    const recvTarget = inferExprModuleTarget(recvNode, luauCtx, scopeTypes);
    if (!recvTarget || recvTarget.isUntypedOrPrimitive) {
        const chain = extractAccessChain(callee);
        return chain && luauCtx.fnReturnInfo.has(chain.join(".")) ? luauCtx.fnReturnInfo.get(chain.join(".")) : null;
    }
    if (CONSTRUCTOR_METHOD_NAMES.has(methodName)) {
        return { ...recvTarget, chainedVia: recvTarget.chainedVia ? [...recvTarget.chainedVia] : undefined };
    }
    // Fluent method call on an already-typed receiver (e.g. `c:withTag("v1")`)
    if (callee.type === "method_index_expression") {
        return { ...recvTarget, chainedVia: [...(recvTarget.chainedVia ?? []), methodName] };
    }
    const chain = extractAccessChain(callee);
    if (chain && luauCtx.fnReturnInfo.has(chain.join(".")))
        return luauCtx.fnReturnInfo.get(chain.join("."));
    if (!recvTarget.spec && !recvTarget.barrel)
        return null;
    return {
        callReturnOf: {
            spec: recvTarget.spec,
            barrel: recvTarget.barrel,
            chain: [...(recvTarget.chain ?? []), methodName],
        },
    };
}

function inferCallModuleTarget(callNode, luauCtx, scopeTypes) {
    const reqSpec = extractRequireSpec(callNode, luauCtx.instancePaths, luauCtx.isBarrelTarget);
    if (reqSpec)
        return { spec: reqSpec, chain: [] };
    const callee = callNode.childForFieldName("name");
    const unwCallee = unwrapExpr(callee);
    if (!unwCallee)
        return null;
    if (unwCallee.type === "identifier" && unwCallee.text === "setmetatable") {
        const mt = unwrapExpr(callNode.childForFieldName("arguments")?.namedChild(1));
        if (mt)
            return inferExprModuleTarget(mt, luauCtx, scopeTypes) ?? (luauCtx.isPrimaryTable(mt.text) ? { sameFileClass: mt.text } : null);
    }
    if (unwCallee.type === "identifier" && luauCtx.fnReturnInfo.has(unwCallee.text))
        return luauCtx.fnReturnInfo.get(unwCallee.text);
    if (callee?.type === "dot_index_expression" || callee?.type === "method_index_expression")
        return inferMemberCallModuleTarget(callee, luauCtx, scopeTypes);
    return null;
}

/** Update `scopeTypes` for local/assignment statements using explicit annotations, casts, or call types. */
export function recordAssignmentScopeTypes(stmtNode, luauCtx, scopeTypes) {
    const vars = stmtNode.namedChild(0);
    const exprs = stmtNode.namedChild(1);
    if (vars?.type !== "variable_list")
        return;
    const varTypes = extractVariableTypeMap(vars);
    let exprIdx = 0;
    for (let i = 0; i < vars.namedChildCount; i++) {
        const lhs = vars.namedChild(i);
        if (lhs?.type !== "identifier")
            continue;
        const explicitTypeNode = varTypes.get(lhs.text);
        const explicitTarget = explicitTypeNode ? resolveLuauTypeNode(explicitTypeNode, luauCtx) : null;
        const rhs = exprs?.type === "expression_list" ? exprs.namedChild(exprIdx) : null;
        exprIdx++;
        const rhsTarget = rhs ? inferExprModuleTarget(rhs, luauCtx, scopeTypes) : null;
        if (explicitTarget && !explicitTarget.isUntypedOrPrimitive) {
            scopeTypes.set(lhs.text, explicitTarget);
        }
        else if (rhsTarget && !rhsTarget.isUntypedOrPrimitive) {
            scopeTypes.set(lhs.text, rhsTarget);
        }
        else if (explicitTarget?.isUntypedOrPrimitive || rhsTarget?.isUntypedOrPrimitive) {
            scopeTypes.set(lhs.text, { isUntypedOrPrimitive: true });
        }
    }
}
