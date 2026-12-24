/**
 * R depth-tier extraction module (plain functions, S3 generics/methods, S4, R6, mixins).
 */
import { buildRecvChainFromExpr, firstParenLineEnd } from "./core.js";
import { R_ASSIGN_OPS, R_RIGHT_ASSIGN_OPS } from "./bindings.js";
import * as H from "./lang-helpers.js";

const R_IMPORT_CALLS = new Set(["library", "require", "source"]);
const R_BASE_GENERICS = new Set([
    "print", "format", "summary", "plot", "str", "toString",
    "as.character", "as.list", "as.data.frame", "as.vector", "as.numeric", "as.matrix",
    "length", "dim", "names", "rev", "sort", "unique",
    "predict", "coef", "residuals", "fitted", "update", "merge", "all.equal", "anova", "confint", "vcov", "logLik",
]);

function rCalleeName(node) {
    const fn = node.childForFieldName("function");
    if (fn?.type === "identifier") return fn.text;
    const rhs = fn?.type === "namespace_operator" ? fn.childForFieldName("rhs") : null;
    return rhs?.type === "identifier" ? rhs.text : null;
}

const rCallArgs = (node) => node.childForFieldName("arguments")?.namedChildren.filter((c) => c.type === "argument") ?? [];
const rStringContent = (node) => (node?.type === "string" ? H.childText(node, "string_content") : null);
const rNamedArg = (node, argName) => rCallArgs(node).find((a) => a.childForFieldName("name")?.text === argName)?.childForFieldName("value") ?? null;

function rIsR6OrMixin(call) {
    const cn = call?.type === "call" ? rCalleeName(call) : null;
    if (cn === "R6Class") return true;
    return cn === "list" && rCallArgs(call).some((a) => {
        const name = a.childForFieldName("name")?.text;
        const val = a.childForFieldName("value");
        return (name === "public" || name === "private") && val?.type === "call" && rCalleeName(val) === "list";
    });
}

function rCtorClassIdent(fn) {
    if (fn?.type !== "extract_operator" || fn.childForFieldName("rhs")?.text !== "new") return null;
    const lhs = fn.childForFieldName("lhs");
    return lhs?.type === "identifier" ? lhs : null;
}

function rLeftAssign(node) {
    if (node.type !== "binary_operator") return null;
    const op = node.childForFieldName("operator")?.text;
    const lhs = node.childForFieldName("lhs");
    const rhs = node.childForFieldName("rhs");
    return op && R_ASSIGN_OPS.has(op) && lhs?.type === "identifier" && rhs ? { name: lhs.text, rhs } : null;
}

function rAssignedFn(node) {
    const left = rLeftAssign(node);
    if (left?.rhs.type === "function_definition") return { name: left.name, fnDef: left.rhs, body: left.rhs.childForFieldName("body") };
    if (node.type !== "function_definition") return null;
    const body = node.childForFieldName("body");
    if (body?.type !== "binary_operator" || !R_RIGHT_ASSIGN_OPS.has(body.childForFieldName("operator")?.text)) return null;
    const rhs = body.childForFieldName("rhs");
    return rhs?.type === "identifier" ? { name: rhs.text, fnDef: node, body: body.childForFieldName("lhs") } : null;
}

function rS3Split(name, generics) {
    const parts = name.split(".");
    for (let i = parts.length - 1; i >= 1; i--) {
        const generic = parts.slice(0, i).join(".");
        if (generics.has(generic) || R_BASE_GENERICS.has(generic)) return { generic, className: parts.slice(i).join(".") };
    }
    return null;
}

function rInferExprType(expr, enclosingClass) {
    if (!expr) return null;
    if (expr.type === "identifier" && expr.text === "self" && enclosingClass) return enclosingClass;
    return expr.type === "call" ? (rCtorClassIdent(expr.childForFieldName("function"))?.text ?? null) : null;
}

function rInferReturnTypeFromBody(bodyNode, enclosingClass) {
    if (!bodyNode) return null;
    const direct = rInferExprType(bodyNode.type === "braced_expression" ? bodyNode.namedChildren.at(-1) : null, enclosingClass)
        ?? rInferExprType(bodyNode, enclosingClass);
    if (direct) return direct;
    let found = null;
    H.walkAst(bodyNode, (n) => {
        if (n.type === "function_definition") return false;
        if (n.type === "call" && rCalleeName(n) === "return") {
            found = rInferExprType(rCallArgs(n)[0]?.childForFieldName("value"), enclosingClass) ?? found;
            return false;
        }
    });
    return found;
}

function collectRExtras(root, ctx) {
    const rGenerics = new Set();
    H.walkAst(root, (node) => {
        const fn = rAssignedFn(node);
        if (!fn) return;
        let useMethodArg;
        H.walkAst(fn.fnDef.childForFieldName("body"), (n) => {
            if (useMethodArg !== undefined) return false;
            if (n.type === "call" && rCalleeName(n) === "UseMethod") {
                const first = rCallArgs(n)[0]?.childForFieldName("value");
                useMethodArg = first?.type === "string" ? (rStringContent(first) ?? "") : "";
                return false;
            }
        });
        if (useMethodArg !== undefined) rGenerics.add(useMethodArg || fn.name);
    });
    return H.collectScopedExtras(root, { rGenerics, rR6Access: null, extraReturnTypes: new Map() }, {
        onNode: (node, scopePath, enclosingClass, state) => {
            const assign = rLeftAssign(node);
            if (!assign) return null;
            const { name, rhs } = assign;
            if (rhs.type === "function_definition" && !enclosingClass) {
                const ret = rInferReturnTypeFromBody(rhs.childForFieldName("body"), null);
                if (ret) state.extraReturnTypes.set(name, ret);
            }
            else if (rhs.type === "call" && rCalleeName(rhs) !== "R6Class" && rCalleeName(rhs) !== "list")
                H.recordRecvChain(rhs, scopePath, name, enclosingClass, ctx, state, rSpec);
            const nextScope = scopePath ? `${scopePath}.${name}` : name;
            if (rhs.type === "function_definition") return { nextScope, nextCls: enclosingClass };
            return rIsR6OrMixin(rhs) ? { nextScope, nextCls: name } : null;
        },
    });
}

function describeR(node, ctx) {
    const assigned = rAssignedFn(node);
    if (assigned) {
        const headerEnd = assigned.body ? assigned.body.startIndex : assigned.fnDef.endIndex;
        const s3 = rS3Split(assigned.name, ctx.rGenerics);
        return s3
            ? { name: s3.generic, idName: `${s3.className}.${s3.generic}`, kind: "method", headerEnd, hashNode: assigned.fnDef, owner: s3.className }
            : { name: assigned.name, kind: "function", headerEnd, hashNode: assigned.fnDef };
    }
    const left = rLeftAssign(node);
    if (left) return rIsR6OrMixin(left.rhs) ? { name: left.name, kind: "class", headerEnd: firstParenLineEnd(ctx.source, left.rhs), hashNode: left.rhs } : null;
    if (node.type === "call") {
        const callee = rCalleeName(node);
        const args = rCallArgs(node);
        if (callee === "setClass") {
            const name = rStringContent(args[0]?.childForFieldName("value"));
            return name ? { name, kind: "class", headerEnd: firstParenLineEnd(ctx.source, node), hashNode: node } : null;
        }
        if (callee === "setMethod") {
            const generic = rStringContent(args[0]?.childForFieldName("value"));
            const className = rStringContent(args[1]?.childForFieldName("value"));
            const fnDef = (args.find((a) => a.childForFieldName("name")?.text === "definition") ?? args[2])?.childForFieldName("value");
            return generic && className && fnDef?.type === "function_definition"
                ? { name: generic, idName: `${className}.${generic}`, kind: "method", headerEnd: H.bodyStartOrEnd(fnDef), hashNode: fnDef, owner: className }
                : null;
        }
        return null;
    }
    if (node.type === "argument" && ctx.rR6Access !== null) {
        const argName = node.childForFieldName("name");
        const value = node.childForFieldName("value");
        if (argName?.type === "identifier" && value?.type === "function_definition")
            return { name: argName.text, kind: "method", headerEnd: H.bodyStartOrEnd(value), hashNode: value };
    }
    return null;
}

function rCalleeInfo(node, ctx) {
    if (rIsR6OrMixin(node)) return null;
    const fn = node.childForFieldName("function");
    if (!fn) return null;
    if (fn.type === "identifier") return { name: fn.text, viaMember: false, siteNode: fn };
    if (fn.type !== "extract_operator" && fn.type !== "namespace_operator") return null;
    const rhs = fn.childForFieldName("rhs");
    if (rhs?.type !== "identifier") return null;
    if (fn.type === "namespace_operator") return { name: rhs.text, viaMember: false, siteNode: rhs };
    const ctorCls = rCtorClassIdent(fn);
    if (ctorCls) return { name: ctorCls.text, viaMember: false, kinds: ["class"], siteNode: ctorCls };
    const lhs = fn.childForFieldName("lhs");
    if (lhs?.type === "identifier") {
        if (lhs.text === "self" || lhs.text === "private") return { name: rhs.text, viaMember: true, receiver: "self", siteNode: rhs };
        if (lhs.text === "super") return { name: rhs.text, viaMember: true, receiver: "super", isSuper: true, siteNode: rhs };
        return { name: rhs.text, viaMember: true, receiver: lhs.text, rBoundRecv: true, kinds: ["function", "method"], siteNode: rhs };
    }
    const recvChain = lhs ? buildRecvChainFromExpr(lhs, ctx, rSpec) : null;
    return { name: rhs.text, viaMember: Boolean(recvChain), ...(recvChain ? { recvChain } : {}), kinds: ["function", "method"], siteNode: rhs };
}

function rR6InheritNode(node) {
    const call = node.type === "binary_operator" ? node.childForFieldName("rhs") : node;
    const val = call?.type === "call" && rCalleeName(call) === "R6Class" ? rNamedArg(call, "inherit") : null;
    if (val?.type === "identifier") return val;
    if (val?.type === "namespace_operator") {
        const rhs = val.childForFieldName("rhs");
        return rhs?.type === "identifier" ? rhs : null;
    }
    return null;
}

export const rSpec = H.buildSpec({
    callTypes: ["call"],
    typeKinds: ["class", "struct"],
    describe: describeR,
    collectFileExtras: collectRExtras,
    collectNodeExtras: (node, desc, ctx) => {
        if (desc.kind !== "function" && desc.kind !== "method") return {};
        const ret = rInferReturnTypeFromBody(desc.hashNode?.childForFieldName?.("body") ?? node.childForFieldName?.("body"), ctx.enclosingClass);
        return ret ? { returnType: ret } : {};
    },
    deriveChildCtx: () => ({ rR6Access: null }),
    adjustUntypedCallee: (callee, recvType, recvChain) => (
        callee.rBoundRecv && !recvType && !recvChain ? { ...callee, viaMember: false, receiver: undefined } : callee
    ),
    firstClassSuperName: (node) => rR6InheritNode(node)?.text ?? null,
    extractHeritage: (node, classId, ctx) => {
        const edges = [];
        const inheritNode = rR6InheritNode(node);
        if (inheritNode) {
            H.pushEdge(edges, { source: classId, relation: "extends", name: inheritNode.text, file: ctx.rel }, inheritNode);
            return edges;
        }
        const call = node.type === "binary_operator" ? node.childForFieldName("rhs") : node;
        if (call?.type === "call" && rCalleeName(call) === "setClass") {
            const val = rNamedArg(call, "contains");
            const names = rStringContent(val) ? [rStringContent(val)]
                : val?.type === "call" && rCalleeName(val) === "c" ? rCallArgs(val).map((a) => rStringContent(a.childForFieldName("value"))).filter(Boolean) : [];
            for (const name of names) H.pushEdge(edges, { source: classId, relation: "extends", name, file: ctx.rel }, call);
        }
        return edges;
    },
    isImport: (node) => {
        const fn = node.type === "call" ? node.childForFieldName("function") : null;
        return fn?.type === "identifier" && R_IMPORT_CALLS.has(fn.text);
    },
    emitImportEdges: (node, ctx, edges) => {
        const fn = node.childForFieldName("function");
        const value = rCallArgs(node)[0]?.childForFieldName("value") ?? null;
        const spec = fn?.text === "source" ? rStringContent(value) : (value?.type === "identifier" ? value.text : rStringContent(value));
        H.emitImportEdge(spec, node, ctx, edges);
    },
    handleCustomWalk: (node, ctx, out, edges, minted) => {
        if (ctx.enclosingKind !== "class" || ctx.rR6Access !== null || node.type !== "argument") return false;
        const argName = node.childForFieldName("name");
        const value = node.childForFieldName("value");
        if (argName?.type !== "identifier" || !["public", "private", "active"].includes(argName.text) || value?.type !== "call" || rCalleeName(value) !== "list")
            return false;
        const accessCtx = { ...ctx, rR6Access: argName.text };
        for (const entry of rCallArgs(value)) ctx.walkFn(entry, accessCtx, out, edges, minted);
        return true;
    },
    calleeName: rCalleeInfo,
    unwrapChainExpr: (expr) => H.unwrapCallChain(expr, { callType: "call", memberType: "extract_operator", objField: "lhs", propField: "rhs", skipMember: (fn) => Boolean(rCtorClassIdent(fn)) || fn.childForFieldName("rhs")?.type !== "identifier" }),
    unwrapCtorExpr: (expr) => {
        const cls = expr?.type === "call" ? rCtorClassIdent(expr.childForFieldName("function")) : null;
        return cls ? { typeName: cls.text, typeArgs: [] } : null;
    },
    receiverExprName: (expr) => (expr?.type === "identifier" ? expr.text : null),
});
