/**
 * High-precision Go semantic drift detector (D8b):
 * - Pointer-vs-value receiver method-set break (`func (s S) M()` -> `func (s *S) M()`):
 *   1. Passing/assigning/returning a value `S` (not `*S`) to an interface requiring `M()`
 *   2. Calling `.M()` directly on an unaddressable value expression (`S{...}.M()`, `getS().M()`)
 */
import { field, named } from "../../graph/types/nodes.js";
import { returnTypeOf, typeOfArg } from "../type-fit.js";

const lineOf = (node) => node.startPosition.row + 1;

function* within(node, types) {
    if (!node) return;
    if (types.test(node.type)) yield node;
    for (const c of node.namedChildren) yield* within(c, types);
}

/** Extracts `Map<"Type.Method", { typeName, methodName, isPtr }>` for Go `method_declaration`s in `root`. */
function collectGoMethodReceivers(root) {
    const out = new Map();
    if (!root) return out;
    for (const m of within(root, /^method_declaration$/)) {
        const name = field(m, "name")?.text;
        const recvParam = field(m, "receiver")?.namedChildren?.[0];
        const recvType = recvParam && field(recvParam, "type");
        if (!name || !recvType) continue;
        const isPtr = recvType.type === "pointer_type";
        const base = (isPtr ? recvType.namedChildren[0]?.text : recvType.text)?.replace(/\[.*$/, "").trim();
        if (base) out.set(`${base}.${name}`, { typeName: base, methodName: name, isPtr });
    }
    return out;
}

/**
 * D8b Detect: finds Go methods whose receiver changed from value `(s S)` to pointer `(s *S)`.
 * Returns `Map<typeName, Set<methodName>>`.
 */
export function goValueToPointerReceivers(beforeRoot, afterRoot) {
    const oldMap = collectGoMethodReceivers(beforeRoot);
    const newMap = collectGoMethodReceivers(afterRoot);
    const out = new Map();
    for (const [key, now] of newMap) {
        const prev = oldMap.get(key);
        if (prev && !prev.isPtr && now.isPtr) {
            if (!out.has(now.typeName)) out.set(now.typeName, new Set());
            out.get(now.typeName).add(now.methodName);
        }
    }
    return out;
}

/** Collects Go interface names (across loaded files in `before`) that require at least one method in `methodSet`. */
function interfacesRequiringMethods(before, methodSet) {
    const ifaceToMethod = new Map();
    for (const [fPath, file] of before.files) {
        if (!fPath.endsWith(".go")) continue;
        for (const node of file.nodes) {
            if (node.kind !== "interface") continue;
            const root = before.tree(fPath);
            if (!root) continue;
            for (const spec of within(root, /^type_spec$/)) {
                if (field(spec, "name")?.text !== node.name) continue;
                const iface = field(spec, "type");
                if (iface?.type !== "interface_type") continue;
                for (const m of named(iface)) {
                    const mn = m.type === "method_elem" ? field(m, "name")?.text : null;
                    if (mn && methodSet.has(mn)) {
                        ifaceToMethod.set(node.name, mn);
                        break;
                    }
                }
            }
        }
    }
    return ifaceToMethod;
}

/** True when Go expression `expr` has non-pointer value type `typeName` (never `&S{}` or `*S`). */
function isGoValueOfType(expr, siteNode, typeName, userTree, callCtx) {
    let cur = expr;
    while (cur?.type === "parenthesized_expression") cur = cur.namedChildren[0];
    if (!cur) return false;
    if (cur.type === "unary_expression" && cur.text.startsWith("&")) return false;
    if (cur.type === "composite_literal") {
        const t = field(cur, "type")?.text?.replace(/\[.*$/, "").split(".").at(-1);
        return t === typeName;
    }
    const cls = typeOfArg(cur, siteNode, "go", userTree, callCtx);
    return cls?.kind === "nominal" && cls.name === typeName && !cls.isPointer;
}

/** True when a Go type node names an interface in `ifaceMap`, returning the broken method name or null. */
function matchGoInterfaceName(typeNode, ifaceMap) {
    if (!typeNode) return null;
    const base = typeNode.text.replace(/^\*/, "").replace(/\[.*$/, "").trim().split(".").at(-1);
    return base && ifaceMap.has(base) ? { ifaceName: base, methodName: ifaceMap.get(base) } : null;
}

/** Checks Go unaddressable value calls (`S{}.M()`, `getS().M()`) for methods that gained pointer receivers. */
function checkUnaddressableGoCalls(userTree, typeName, methods, callCtx, found) {
    for (const call of within(userTree, /^call_expression$/)) {
        const fn = field(call, "function");
        if (fn?.type !== "selector_expression") continue;
        const mName = field(fn, "field")?.text;
        if (!mName || !methods.has(mName)) continue;
        const opnd = field(fn, "operand");
        if (
            (opnd?.type === "composite_literal" || opnd?.type === "call_expression") &&
            isGoValueOfType(opnd, call, typeName, userTree, callCtx)
        ) {
            found.push({
                line: lineOf(call),
                name: mName,
                symbol: `${typeName}.${mName}`,
                reason: "now has a pointer receiver (cannot call on unaddressable value)",
            });
        }
    }
}

/** Checks Go value-to-interface assignments, returns, and call arguments for methods that gained pointer receivers. */
function checkGoInterfaceValueSites(user, userTree, typeName, ifaceMap, callCtx, found) {
    const pushIfaceBreak = (node, hit) =>
        found.push({
            line: lineOf(node),
            name: hit.methodName,
            symbol: `${typeName}.${hit.methodName}`,
            reason: `now has a pointer receiver (\`${typeName}\` value no longer implements \`${hit.ifaceName}\`)`,
        });
    for (const spec of within(userTree, /^var_spec$/)) {
        const hit = matchGoInterfaceName(field(spec, "type"), ifaceMap);
        if (!hit) continue;
        for (const val of field(spec, "value")?.namedChildren ?? []) {
            if (isGoValueOfType(val, spec, typeName, userTree, callCtx)) pushIfaceBreak(val, hit);
        }
    }
    for (const ret of within(userTree, /^return_statement$/)) {
        let enc = ret.parent;
        while (enc && !/^(?:function_declaration|method_declaration|func_literal)$/.test(enc.type)) enc = enc.parent;
        const hit = enc && matchGoInterfaceName(returnTypeOf(enc, user), ifaceMap);
        if (!hit) continue;
        for (const val of ret.namedChildren[0]?.namedChildren ?? []) {
            if (isGoValueOfType(val, ret, typeName, userTree, callCtx)) pushIfaceBreak(val, hit);
        }
    }
    for (const call of within(userTree, /^call_expression$/)) {
        const args = named(field(call, "arguments"));
        for (let i = 0; i < args.length; i++) {
            if (!isGoValueOfType(args[i], call, typeName, userTree, callCtx)) continue;
            const paramCls = callCtx?.paramTypeAt?.(call, i);
            const ifaceName = paramCls?.kind === "nominal" && !paramCls.isPointer ? paramCls.name : null;
            if (ifaceName && ifaceMap.has(ifaceName)) {
                pushIfaceBreak(args[i], { ifaceName, methodName: ifaceMap.get(ifaceName) });
            }
        }
    }
}

/** D8b Check: flags Go callers passing value `S` to an interface requiring pointer-receiver `M()`, or calling `S{}.M()`. */
export function checkGoPtrReceiverUses(before, user, userTree, ptrChanges, callCtx) {
    if (!ptrChanges?.size || !userTree) return [];
    const found = [];
    for (const [typeName, methods] of ptrChanges) {
        checkUnaddressableGoCalls(userTree, typeName, methods, callCtx, found);
        const ifaceMap = interfacesRequiringMethods(before, methods);
        if (ifaceMap.size) checkGoInterfaceValueSites(user, userTree, typeName, ifaceMap, callCtx, found);
    }
    return found;
}
