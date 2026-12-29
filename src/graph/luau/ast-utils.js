import { posix } from "node:path";
import { HIGHER_ORDER_DEF_WRAPPERS } from "./normalize.js";

const TABLE_WRAPPER_FNS = new Set(["table.freeze", "setmetatable", "table.clone"]);

const INIT_LUAU_RE = /^init(?:\.(?:client|server))?\.(?:luau|lua)$/i;

export const nodeLine = (node) =>
    typeof node?.startPosition?.row === "number" && node.startPosition.row >= 0
        ? node.startPosition.row + 1
        : undefined;
export const isInitLuau = (rel) => INIT_LUAU_RE.test(posix.basename(rel));
export const isChunkReturnedFunction = (fn) =>
    Boolean(
        fn?.type === "function_definition" &&
            fn.parent?.type === "expression_list" &&
            fn.parent.parent?.type === "return_statement" &&
            fn.parent.parent.parent?.type === "chunk",
    );

/** Extract LHS variables paired with optional type annotations using raw child indices (skipping `:` and `,`). */
export function extractLuauAssignmentVars(vars) {
    if (vars?.type !== "variable_list") return [];
    const out = [];
    const count = vars.childCount ?? 0;
    for (let i = 0; i < count; i++) {
        if (vars.fieldNameForChild(i) !== "name") continue;
        const node = vars.child(i);
        if (!node) continue;
        let typeNode = null;
        if (i + 2 < count && vars.child(i + 1)?.type === ":" && vars.child(i + 2)?.isNamed) {
            typeNode = vars.child(i + 2);
            i += 2;
        }
        out.push({ node, typeNode });
    }
    return out;
}

export function isInsideNestedFunction(node) {
    for (let p = node.parent; p; p = p.parent) {
        if (p.type === "function_declaration" || (p.type === "function_definition" && !isChunkReturnedFunction(p)))
            return true;
    }
    return false;
}

export function isInsideChunkReturnedFunction(node) {
    for (let p = node.parent; p; p = p.parent) if (isChunkReturnedFunction(p)) return true;
    return false;
}

export function unwrapExpr(node) {
    let cur = node;
    while (cur && (cur.type === "parenthesized_expression" || cur.type === "cast_expression")) cur = cur.namedChild(0);
    return cur;
}

export function extractAccessChain(node) {
    let cur = unwrapExpr(node);
    if (!cur) return null;
    const parts = [];
    while (cur) {
        cur = unwrapExpr(cur);
        if (!cur) return null;
        if (cur.type === "identifier") {
            parts.push(cur.text);
            return parts.reverse();
        }
        if (cur.type === "dot_index_expression" || cur.type === "method_index_expression") {
            const key = cur.childForFieldName(cur.type === "dot_index_expression" ? "field" : "method");
            if (!key) return null;
            parts.push(key.text);
            cur = cur.childForFieldName("table");
            continue;
        }
        return null;
    }
    return null;
}

export function tableWrapperArg0(callNode) {
    if (callNode?.type !== "function_call") return null;
    const chain = extractAccessChain(unwrapExpr(callNode.childForFieldName("name")));
    return chain && TABLE_WRAPPER_FNS.has(chain.join("."))
        ? (callNode.childForFieldName("arguments")?.namedChild(0) ?? null)
        : null;
}

export function unwrapTableConstructor(rawNode, maxDepth = 5) {
    let cur = unwrapExpr(rawNode);
    for (let d = 0; cur && d < maxDepth; d++) {
        if (cur.type === "table_constructor") return cur;
        const inner = tableWrapperArg0(cur);
        if (!inner) return null;
        cur = unwrapExpr(inner);
    }
    return cur?.type === "table_constructor" ? cur : null;
}

export function extractStringLiteral(node) {
    const n = unwrapExpr(node);
    if (!n) return null;
    if (n.type === "string")
        return (n.namedChildren?.find((c) => c.type === "string_content") ?? n.child?.(1))?.text?.trim() || null;
    return n.type === "arguments" ? extractStringLiteral(n.namedChild(0)) : null;
}

export function unwrapFunctionDef(rawNode) {
    const n = unwrapExpr(rawNode);
    if (!n) return null;
    if (n.type === "function_definition") return n;
    if (n.type === "function_call") {
        const chain = extractAccessChain(n.childForFieldName("name"));
        const args =
            chain && HIGHER_ORDER_DEF_WRAPPERS.has(chain[chain.length - 1]) ? n.childForFieldName("arguments") : null;
        const lastArg = args?.namedChildCount > 0 ? unwrapExpr(args.namedChild(args.namedChildCount - 1)) : null;
        if (lastArg?.type === "function_definition") return lastArg;
    }
    return null;
}

export function findReturnedTableName(rootNode) {
    for (let i = rootNode.namedChildCount - 1; i >= 0; i--) {
        const child = rootNode.namedChild(i);
        if (child?.type !== "return_statement") continue;
        let cur = unwrapExpr(child.namedChild(0)?.namedChild(0));
        for (let d = 0; cur && d < 5; d++) {
            if (cur.type === "identifier") return cur.text;
            if (cur.type !== "function_call") break;
            const callee = unwrapExpr(cur.childForFieldName("name")),
                args = cur.childForFieldName("arguments"),
                a0 = unwrapExpr(args?.namedChild(0));
            if (callee?.type === "identifier" && callee.text === "setmetatable" && a0?.type === "table_constructor") {
                const a1 = unwrapExpr(args?.namedChild(1));
                if (a1?.type === "identifier") return a1.text;
            }
            cur = a0;
        }
    }
    return null;
}

export function extractParamNames(paramsNode) {
    const out = [];
    for (let i = 0; i < (paramsNode?.namedChildCount ?? 0); i++) {
        const p = paramsNode.namedChild(i);
        if (p?.type === "identifier") out.push(p.text);
        else if (p?.type === "parameter") {
            const nm = p.childForFieldName("name") ?? p.namedChildren?.find((c) => c.type === "identifier");
            if (nm?.text) out.push(nm.text);
        }
    }
    return out;
}

export function findChunkReturnedFunctionParam(rootNode) {
    for (let i = rootNode.namedChildCount - 1; i >= 0; i--) {
        const child = rootNode.namedChild(i);
        if (child?.type !== "return_statement") continue;
        const expr = unwrapExpr(child.namedChild(0)?.namedChild(0));
        if (expr?.type === "function_definition") {
            return (
                extractParamNames(
                    expr.childForFieldName("parameters") ?? expr.namedChildren?.find((c) => c.type === "parameters"),
                )[0] ?? null
            );
        }
    }
    return null;
}

export function exprContainsRequire(rawNode) {
    const n = unwrapExpr(rawNode);
    if (!n) return false;
    if (n.type === "function_call") {
        const fn = unwrapExpr(n.childForFieldName("name"));
        if (fn?.type === "identifier" && fn.text === "require") return true;
    }
    for (let i = 0; i < n.namedChildCount; i++) if (exprContainsRequire(n.namedChild(i))) return true;
    return false;
}

export function isLuauAstTypeContext(node, lines) {
    for (let p = node; p; p = p.parent) {
        if (p.type === "type_definition" || p.type.endsWith("_type")) return true;
        if (
            (p.type === "cast_expression" || (p.type === "parameter" && p.namedChildCount >= 2)) &&
            node.startIndex >= (p.namedChild(1)?.startIndex ?? Infinity)
        )
            return true;
        if (p.parent?.type === "variable_list" && p.previousSibling?.type === ":") return true;
        if (
            (p.parent?.type === "function_declaration" || p.parent?.type === "function_definition") &&
            p.previousSibling?.type === ":"
        )
            return true;
        if (
            p.type === "function_declaration" &&
            /^(?:export\s+)?type\s+function\b/.test((lines?.[p.startPosition.row] || "").trimStart())
        )
            return true;
    }
    return false;
}

export function isInsideRequireCall(node) {
    for (let p = node.parent; p; p = p.parent) {
        if (p.type === "function_call") {
            const fn = unwrapExpr(p.childForFieldName("name"));
            if (fn?.type === "identifier" && fn.text === "require") return true;
        }
        if (p.type === "chunk" || p.type === "assignment_statement") return false;
    }
    return false;
}

export function findFnReturnTypeNode(fnNode) {
    if (!fnNode || (fnNode.type !== "function_declaration" && fnNode.type !== "function_definition")) return null;
    const params = fnNode.childForFieldName("parameters") ?? fnNode.namedChildren?.find((c) => c.type === "parameters");
    const block = fnNode.childForFieldName("body") ?? fnNode.namedChildren?.find((c) => c.type === "block");
    if (!params || !block) return null;
    for (let i = 0; i < fnNode.namedChildCount; i++) {
        const ch = fnNode.namedChild(i);
        if (ch.startIndex > params.endIndex && ch.endIndex <= block.startIndex && ch.type !== "block") return ch;
    }
    return null;
}

// ── Roblox Instance Path & require(...) Specifier Evaluation ─────────────────

function applyPathStep(basePath, step) {
    if (!basePath || !step) return null;
    const parts = [...basePath.parts];
    let parents = basePath.parents;
    for (const seg of step.split("/").filter(Boolean)) {
        if (seg === "Parent" || seg === "..") {
            if (parts.length) parts.pop();
            else parents++;
        } else if (seg !== ".") parts.push(seg);
    }
    return { base: basePath.base, parents, parts };
}

export function evalLuauCallPath(node, instancePaths, isBarrelTarget, paramNames = null) {
    const callee = node.childForFieldName("name"),
        args = node.childForFieldName("arguments");
    if (callee?.type !== "method_index_expression") return null;
    const tbl = callee.childForFieldName("table"),
        mth = callee.childForFieldName("method")?.text;
    if (mth === "WaitForChild" || mth === "FindFirstChild") {
        const child = extractStringLiteral(args),
            bp = evalInstancePath(tbl, instancePaths, isBarrelTarget, paramNames);
        return bp && child ? applyPathStep(bp, child) : null;
    }
    if (mth === "GetService" && tbl?.type === "identifier" && tbl.text === "game") {
        const svc = extractStringLiteral(args);
        return svc ? { base: "root", parents: 0, parts: [svc] } : null;
    }
    return mth === "Clone" ? evalInstancePath(tbl, instancePaths, isBarrelTarget, paramNames) : null;
}

export function evalInstancePath(rawNode, instancePaths, isBarrelTarget, paramNames = null) {
    const node = unwrapExpr(rawNode);
    if (!node) return null;
    if (node.type === "binary_expression") {
        return (
            evalInstancePath(node.namedChild(1), instancePaths, isBarrelTarget, paramNames) ??
            evalInstancePath(node.namedChild(0), instancePaths, isBarrelTarget, paramNames)
        );
    }
    if (node.type === "identifier") {
        if (node.text === "script") return { base: "script", parents: 0, parts: [] };
        if (node.text === "game") return { base: "root", parents: 0, parts: [] };
        if (node.text === "workspace") return { base: "root", parents: 0, parts: ["Workspace"] };
        const b = instancePaths?.get(node.text);
        return b ? { base: b.base, parents: b.parents, parts: [...b.parts] } : null;
    }
    if (node.type === "dot_index_expression") {
        const fullChain = extractAccessChain(node);
        const hit = fullChain && instancePaths?.get(fullChain.join("."));
        if (hit) return { base: hit.base, parents: hit.parents, parts: [...hit.parts] };
        const tbl = node.childForFieldName("table"),
            fld = node.childForFieldName("field");
        if (!tbl || !fld) return null;
        const tblChain = extractAccessChain(tbl),
            head = tblChain?.[0],
            tail = tblChain?.[tblChain.length - 1];
        if (
            tblChain &&
            ((isBarrelTarget && (isBarrelTarget(tail) || isBarrelTarget(head))) ||
                (paramNames?.has(head) && tblChain.length === 1))
        ) {
            if (fld.text === "script") return { base: "root", parents: 0, parts: [] };
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(fld.text)) return { base: "root", parents: 0, parts: [fld.text] };
        }
        const bp = evalInstancePath(tbl, instancePaths, isBarrelTarget, paramNames);
        return bp ? applyPathStep(bp, fld.text) : null;
    }
    if (node.type === "bracket_index_expression") {
        const key = extractStringLiteral(node.childForFieldName("field") ?? node.namedChild(1));
        const bp = evalInstancePath(
            node.childForFieldName("table") ?? node.namedChild(0),
            instancePaths,
            isBarrelTarget,
            paramNames,
        );
        return bp && key ? applyPathStep(bp, key) : null;
    }
    return node.type === "function_call" ? evalLuauCallPath(node, instancePaths, isBarrelTarget, paramNames) : null;
}

export function instancePathToSpec(p) {
    if (!p) return null;
    const tail = p.parts.join("/");
    if (p.base === "root") return tail ? `@root/${tail}` : "@root";
    if (p.parents === 0) return tail ? `@self/${tail}` : "@self";
    if (p.parents === 1) return tail ? `./${tail}` : ".";
    const up = "../".repeat(p.parents - 1);
    return tail ? `${up}${tail}` : up.replace(/\/$/, "");
}

export function extractRequireSpec(rawNode, instancePaths, isBarrelTarget) {
    const node = unwrapExpr(rawNode);
    if (node?.type !== "function_call") return null;
    const fn = unwrapExpr(node.childForFieldName("name")),
        args = node.childForFieldName("arguments");
    if (fn?.type !== "identifier" || !args) return null;
    const argNode =
        fn.text === "require"
            ? args.namedChild(0)
            : fn.text === "pcall" && unwrapExpr(args.namedChild(0))?.text === "require"
              ? args.namedChild(1)
              : fn.text === "xpcall" && unwrapExpr(args.namedChild(0))?.text === "require"
                ? args.namedChild(2)
                : null;
    const n = unwrapExpr(argNode);
    if (!n) return null;
    return extractStringLiteral(n) ?? instancePathToSpec(evalInstancePath(n, instancePaths, isBarrelTarget));
}
