/**
 * Shared Luau AST inspection, unwrapping, and scope predicates.
 */
import { posix } from "node:path";
import { HIGHER_ORDER_DEF_WRAPPERS } from "./normalize.js";

const TABLE_WRAPPER_FNS = new Set(["table.freeze", "setmetatable", "table.clone"]);

/** Return 1-based AST start line for a tree-sitter node, or undefined. */
export function nodeLine(node) {
    const row = node?.startPosition?.row;
    return typeof row === "number" && row >= 0 ? row + 1 : undefined;
}

/** Check whether a relative path is a Luau/Lua barrel `init.*` module. */
export function isInitLuau(rel) {
    const b = posix.basename(rel);
    return b === "init.luau" || b === "init.lua" || b.startsWith("init.");
}

/** Check if `fnNode` is the chunk's directly returned function (`return function(...) ... end`). */
export function isChunkReturnedFunction(fnNode) {
    if (!fnNode || fnNode.type !== "function_definition")
        return false;
    const p1 = fnNode.parent;
    const p2 = p1?.parent;
    const p3 = p2?.parent;
    return p1?.type === "expression_list" && p2?.type === "return_statement" && p3?.type === "chunk";
}

/** Check if `node` sits inside any non-chunk-returned nested function. */
export function isInsideNestedFunction(node) {
    let p = node.parent;
    while (p) {
        if (p.type === "function_declaration")
            return true;
        if (p.type === "function_definition" && !isChunkReturnedFunction(p))
            return true;
        p = p.parent;
    }
    return false;
}

/** Check if `node` is inside the chunk-returned initializer function. */
export function isInsideChunkReturnedFunction(node) {
    let p = node.parent;
    while (p) {
        if (isChunkReturnedFunction(p))
            return true;
        p = p.parent;
    }
    return false;
}

/** Strip outer `parenthesized_expression` and `cast_expression` wrappers. */
export function unwrapExpr(node) {
    let cur = node;
    while (cur && (cur.type === "parenthesized_expression" || cur.type === "cast_expression")) {
        cur = cur.namedChild(0);
    }
    return cur;
}

/** Extract dotted/colon identifier chain from identifier, dot, or method index expressions. */
export function extractAccessChain(node) {
    const cur0 = unwrapExpr(node);
    if (!cur0)
        return null;
    const parts = [];
    let cur = cur0;
    while (cur) {
        cur = unwrapExpr(cur);
        if (!cur)
            return null;
        if (cur.type === "identifier") {
            parts.push(cur.text);
            return parts.reverse();
        }
        if (cur.type === "dot_index_expression") {
            const f = cur.childForFieldName("field");
            if (!f)
                return null;
            parts.push(f.text);
            cur = cur.childForFieldName("table");
            continue;
        }
        if (cur.type === "method_index_expression") {
            const m = cur.childForFieldName("method");
            if (!m)
                return null;
            parts.push(m.text);
            cur = cur.childForFieldName("table");
            continue;
        }
        return null;
    }
    return null;
}

export function tableWrapperArg0(callNode) {
    if (!callNode || callNode.type !== "function_call")
        return null;
    const callee = unwrapExpr(callNode.childForFieldName("name"));
    const chain = extractAccessChain(callee);
    const fnName = chain ? chain.join(".") : null;
    if (!fnName || !TABLE_WRAPPER_FNS.has(fnName))
        return null;
    const args = callNode.childForFieldName("arguments");
    return args?.namedChild(0) ?? null;
}

/** Unwrap `table.freeze` / `setmetatable` / `table.clone` calls to their inner `table_constructor`. */
export function unwrapTableConstructor(rawNode, maxDepth = 5) {
    let cur = unwrapExpr(rawNode);
    for (let d = 0; cur && d < maxDepth; d++) {
        if (cur.type === "table_constructor")
            return cur;
        if (cur.type === "function_call") {
            const inner = tableWrapperArg0(cur);
            if (!inner)
                return null;
            cur = unwrapExpr(inner);
            continue;
        }
        return null;
    }
    return cur?.type === "table_constructor" ? cur : null;
}

/** Extract trimmed string literal text from a string node or single-arg wrapper. */
export function extractStringLiteral(node) {
    const n = unwrapExpr(node);
    if (!n)
        return null;
    if (n.type === "string") {
        const content = n.namedChildren?.find((c) => c.type === "string_content") ?? n.child?.(1);
        return content?.text?.trim() || null;
    }
    if (n.type === "arguments") {
        return extractStringLiteral(n.namedChild(0));
    }
    return null;
}

/** Unwrap direct `function_definition` or higher-order wrapper calls (`debounce`, `memoize`, etc.). */
export function unwrapFunctionDef(rawNode) {
    const n = unwrapExpr(rawNode);
    if (!n)
        return null;
    if (n.type === "function_definition")
        return n;
    if (n.type === "function_call") {
        const chain = extractAccessChain(n.childForFieldName("name"));
        const last = chain ? chain[chain.length - 1] : null;
        if (last && HIGHER_ORDER_DEF_WRAPPERS.has(last)) {
            const args = n.childForFieldName("arguments");
            if (args && args.namedChildCount > 0) {
                const lastArg = unwrapExpr(args.namedChild(args.namedChildCount - 1));
                if (lastArg?.type === "function_definition")
                    return lastArg;
            }
        }
    }
    return null;
}

function extractReturnedTableFromExpr(expr) {
    let cur = expr;
    for (let d = 0; cur && d < 5; d++) {
        if (cur.type === "identifier")
            return cur.text;
        if (cur.type !== "function_call")
            break;
        const callee = unwrapExpr(cur.childForFieldName("name"));
        const args = cur.childForFieldName("arguments");
        const firstArg = unwrapExpr(args?.namedChild(0));
        // `return setmetatable({}, Class)` -> `Class` is the module metatable
        if (callee?.type === "identifier" && callee.text === "setmetatable" && firstArg?.type === "table_constructor") {
            const secondArg = unwrapExpr(args?.namedChild(1));
            if (secondArg?.type === "identifier")
                return secondArg.text;
        }
        if (!firstArg)
            break;
        cur = firstArg;
    }
    return null;
}

/** Find the module table name returned at chunk top-level (`return M` or `return setmetatable({}, M)`). */
export function findReturnedTableName(rootNode) {
    for (let i = rootNode.namedChildCount - 1; i >= 0; i--) {
        const child = rootNode.namedChild(i);
        if (child?.type !== "return_statement")
            continue;
        const hit = extractReturnedTableFromExpr(unwrapExpr(child.namedChild(0)?.namedChild(0)));
        if (hit)
            return hit;
    }
    return null;
}

/** Extract parameter identifier names from a `parameters` AST node. */
export function extractParamNames(paramsNode) {
    const out = [];
    if (!paramsNode)
        return out;
    for (let i = 0; i < paramsNode.namedChildCount; i++) {
        const p = paramsNode.namedChild(i);
        if (!p)
            continue;
        if (p.type === "identifier") {
            out.push(p.text);
        }
        else if (p.type === "parameter") {
            const nameNode = p.childForFieldName("name") ?? p.namedChildren?.find((c) => c.type === "identifier");
            if (nameNode?.text)
                out.push(nameNode.text);
        }
    }
    return out;
}

/** Find first parameter name of `return function(app) ... end` DI initializers. */
export function findChunkReturnedFunctionParam(rootNode) {
    for (let i = rootNode.namedChildCount - 1; i >= 0; i--) {
        const child = rootNode.namedChild(i);
        if (child?.type === "return_statement") {
            const expr = unwrapExpr(child.namedChild(0)?.namedChild(0));
            if (expr?.type === "function_definition") {
                const params = expr.childForFieldName("parameters") ?? expr.namedChildren?.find((c) => c.type === "parameters");
                return extractParamNames(params)[0] ?? null;
            }
        }
    }
    return null;
}

/** Check whether an AST subtree contains a `require(...)` call. */
export function exprContainsRequire(rawNode) {
    const n = unwrapExpr(rawNode);
    if (!n)
        return false;
    if (n.type === "function_call") {
        const fn = unwrapExpr(n.childForFieldName("name"));
        if (fn?.type === "identifier" && fn.text === "require")
            return true;
    }
    for (let i = 0; i < n.namedChildCount; i++) {
        if (exprContainsRequire(n.namedChild(i)))
            return true;
    }
    return false;
}

/** Check whether `node` sits inside a Luau type position (annotations, casts, `type_definition`). */
export function isLuauAstTypeContext(node, lines) {
    let p = node;
    while (p) {
        if (p.type === "type_definition" || p.type.endsWith("_type"))
            return true;
        if (p.type === "cast_expression")
            return node.startIndex >= (p.namedChild(1)?.startIndex ?? Infinity);
        if (p.type === "parameter" && p.namedChildCount >= 2)
            return node.startIndex >= (p.namedChild(1)?.startIndex ?? Infinity);
        if (p.type === "function_declaration") {
            const hdr = (lines?.[p.startPosition.row] || "").trimStart();
            if (/^(?:export\s+)?type\s+function\b/.test(hdr))
                return true;
        }
        p = p.parent;
    }
    return false;
}

/** Check whether `node` is an argument inside a `require(...)` call. */
export function isInsideRequireCall(node) {
    let p = node.parent;
    while (p) {
        if (p.type === "function_call") {
            const fn = unwrapExpr(p.childForFieldName("name"));
            if (fn?.type === "identifier" && fn.text === "require")
                return true;
        }
        if (p.type === "chunk" || p.type === "assignment_statement")
            return false;
        p = p.parent;
    }
    return false;
}
