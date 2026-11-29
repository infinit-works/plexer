/**
 * Roblox Instance path & `require(...)` specifier evaluation (`script.Parent`, `game:GetService`, `:WaitForChild`).
 */
import { extractAccessChain, extractStringLiteral, unwrapExpr } from "./ast-utils.js";

function applyPathStep(basePath, step) {
    if (!basePath || !step)
        return null;
    const parts = [...basePath.parts];
    let parents = basePath.parents;
    for (const seg of step.split("/").filter(Boolean)) {
        if (seg === "Parent" || seg === "..") {
            if (parts.length > 0)
                parts.pop();
            else
                parents++;
        }
        else if (seg !== ".") {
            parts.push(seg);
        }
    }
    return { base: basePath.base, parents, parts };
}

function evalLuauIdentifierPath(node, instancePaths) {
    if (node.text === "script")
        return { base: "script", parents: 0, parts: [] };
    if (node.text === "game")
        return { base: "root", parents: 0, parts: [] };
    if (instancePaths?.has(node.text)) {
        const b = instancePaths.get(node.text);
        return { base: b.base, parents: b.parents, parts: [...b.parts] };
    }
    return null;
}

function evalLuauDotIndexPath(node, instancePaths, isBarrelTarget, paramNames = null) {
    const fullChain = extractAccessChain(node);
    if (fullChain && instancePaths?.has(fullChain.join("."))) {
        const b = instancePaths.get(fullChain.join("."));
        return { base: b.base, parents: b.parents, parts: [...b.parts] };
    }
    const tbl = node.childForFieldName("table");
    const fld = node.childForFieldName("field");
    if (!tbl || !fld)
        return null;
    const tblChain = extractAccessChain(tbl);
    const tblHead = tblChain?.[0];
    const tblTail = tblChain?.[tblChain.length - 1];
    if (tblChain && ((isBarrelTarget && (isBarrelTarget(tblTail) || isBarrelTarget(tblHead))) || (paramNames && tblHead && paramNames.has(tblHead) && tblChain.length === 1))) {
        if (fld.text === "script")
            return { base: "root", parents: 0, parts: [] };
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(fld.text))
            return { base: "root", parents: 0, parts: [fld.text] };
    }
    const basePath = evalInstancePath(tbl, instancePaths, isBarrelTarget, paramNames);
    return basePath ? applyPathStep(basePath, fld.text) : null;
}

/** Evaluate `:WaitForChild`, `:FindFirstChild`, `game:GetService`, or `:Clone` into an instance path. */
export function evalLuauCallPath(node, instancePaths, isBarrelTarget, paramNames = null) {
    const callee = node.childForFieldName("name");
    const args = node.childForFieldName("arguments");
    if (callee?.type !== "method_index_expression")
        return null;
    const tbl = callee.childForFieldName("table");
    const mth = callee.childForFieldName("method")?.text;
    if (mth === "WaitForChild" || mth === "FindFirstChild") {
        const childName = extractStringLiteral(args);
        const basePath = evalInstancePath(tbl, instancePaths, isBarrelTarget, paramNames);
        return basePath && childName ? applyPathStep(basePath, childName) : null;
    }
    if (mth === "GetService" && tbl?.type === "identifier" && tbl.text === "game") {
        const svc = extractStringLiteral(args);
        return svc ? { base: "root", parents: 0, parts: [svc] } : null;
    }
    return mth === "Clone" ? evalInstancePath(tbl, instancePaths, isBarrelTarget, paramNames) : null;
}

/** Evaluate a Roblox instance expression (`script.Parent.X`, `game:GetService("...")`, etc.) into `{ base, parents, parts }`. */
export function evalInstancePath(rawNode, instancePaths, isBarrelTarget, paramNames = null) {
    const node = unwrapExpr(rawNode);
    if (!node)
        return null;
    if (node.type === "binary_expression") {
        return evalInstancePath(node.namedChild(1), instancePaths, isBarrelTarget, paramNames) ?? evalInstancePath(node.namedChild(0), instancePaths, isBarrelTarget, paramNames);
    }
    if (node.type === "identifier")
        return evalLuauIdentifierPath(node, instancePaths);
    if (node.type === "dot_index_expression")
        return evalLuauDotIndexPath(node, instancePaths, isBarrelTarget, paramNames);
    if (node.type === "bracket_index_expression") {
        const tbl = node.childForFieldName("table") ?? node.namedChild(0);
        const idx = node.childForFieldName("field") ?? node.namedChild(1);
        const key = extractStringLiteral(idx);
        const basePath = evalInstancePath(tbl, instancePaths, isBarrelTarget, paramNames);
        return basePath && key ? applyPathStep(basePath, key) : null;
    }
    if (node.type === "function_call")
        return evalLuauCallPath(node, instancePaths, isBarrelTarget, paramNames);
    return null;
}

/** Convert an evaluated instance path object to a normalized `@root/`, `@self/`, or relative specifier. */
export function instancePathToSpec(p) {
    if (!p)
        return null;
    if (p.base === "root") {
        return p.parts.length > 0 ? `@root/${p.parts.join("/")}` : "@root";
    }
    if (p.parents === 0) {
        return p.parts.length > 0 ? `@self/${p.parts.join("/")}` : "@self";
    }
    if (p.parents === 1) {
        return p.parts.length > 0 ? `./${p.parts.join("/")}` : ".";
    }
    const up = "../".repeat(p.parents - 1);
    return p.parts.length > 0 ? `${up}${p.parts.join("/")}` : up.replace(/\/$/, "");
}

/** Parse a `require(...)` argument node into a module specifier string. */
export function parseRequireSpec(argNode, instancePaths, isBarrelTarget) {
    const n = unwrapExpr(argNode);
    if (!n)
        return null;
    const str = extractStringLiteral(n);
    if (str)
        return str;
    const instPath = evalInstancePath(n, instancePaths, isBarrelTarget);
    if (instPath)
        return instancePathToSpec(instPath);
    return null;
}

/** Extract the require target specifier from `require(x)` or `pcall(require, x)`. */
export function extractRequireSpec(rawNode, instancePaths, isBarrelTarget) {
    const node = unwrapExpr(rawNode);
    if (!node || node.type !== "function_call")
        return null;
    const fn = unwrapExpr(node.childForFieldName("name"));
    if (!fn || fn.type !== "identifier")
        return null;
    const args = node.childForFieldName("arguments");
    if (!args)
        return null;
    if (fn.text === "require") {
        return parseRequireSpec(args.namedChild(0), instancePaths, isBarrelTarget);
    }
    if ((fn.text === "pcall" || fn.text === "xpcall") && unwrapExpr(args.namedChild(0))?.text === "require") {
        return parseRequireSpec(args.namedChild(1), instancePaths, isBarrelTarget);
    }
    return null;
}
