/**
 * R depth-tier extraction module (plain functions, S3 generics/methods, S4, R6, mixins).
 */
import { buildRecvChainFromExpr, firstParenLineEnd, withSite } from "./core.js";
import { R_ASSIGN_OPS, R_RIGHT_ASSIGN_OPS } from "./bindings.js";

const R_CALL_TYPES = new Set(["call"]);
const R_IMPORT_CALLS = new Set(["library", "require", "source"]);

const R_BASE_GENERICS = new Set([
    "print", "format", "summary", "plot", "str", "toString",
    "as.character", "as.list", "as.data.frame", "as.vector", "as.numeric", "as.matrix",
    "length", "dim", "names", "rev", "sort", "unique",
    "predict", "coef", "residuals", "fitted", "update", "merge", "all.equal", "anova", "confint", "vcov", "logLik",
]);

function rCalleeName(node) {
    const fn = node.childForFieldName("function");
    if (fn?.type === "identifier")
        return fn.text;
    if (fn?.type === "namespace_operator") {
        const rhs = fn.childForFieldName("rhs");
        return rhs?.type === "identifier" ? rhs.text : null;
    }
    return null;
}

function rCallArgs(node) {
    return node.childForFieldName("arguments")?.namedChildren.filter((c) => c.type === "argument") ?? [];
}

function rStringContent(node) {
    if (node?.type !== "string")
        return null;
    const content = node.namedChildren.find((c) => c.type === "string_content");
    return content?.text ?? null;
}

function rNamedArg(node, argName) {
    const arg = rCallArgs(node).find((a) => a.childForFieldName("name")?.text === argName);
    return arg?.childForFieldName("value") ?? null;
}

function rIsMixinContainer(node) {
    return rCallArgs(node).some((a) => {
        const name = a.childForFieldName("name")?.text;
        if (name !== "public" && name !== "private")
            return false;
        const value = a.childForFieldName("value");
        return value?.type === "call" && rCalleeName(value) === "list";
    });
}

function rStringOrCVector(value) {
    if (!value)
        return [];
    const single = rStringContent(value);
    if (single)
        return [single];
    if (value.type === "call" && rCalleeName(value) === "c") {
        return rCallArgs(value)
            .map((a) => rStringContent(a.childForFieldName("value")))
            .filter((s) => !!s);
    }
    return [];
}

function rR6ParentClass(node) {
    const call = node.type === "binary_operator" ? node.childForFieldName("rhs") : node;
    if (call?.type !== "call" || rCalleeName(call) !== "R6Class")
        return null;
    const value = rNamedArg(call, "inherit");
    return value?.type === "identifier" ? value.text : null;
}

function rS3Split(name, generics) {
    const parts = name.split(".");
    if (parts.length < 2)
        return null;
    for (let i = parts.length - 1; i >= 1; i--) {
        const generic = parts.slice(0, i).join(".");
        if (generics.has(generic) || R_BASE_GENERICS.has(generic)) {
            return { generic, className: parts.slice(i).join(".") };
        }
    }
    return null;
}

function findUseMethodArg(node) {
    if (!node)
        return undefined;
    if (node.type === "call" && rCalleeName(node) === "UseMethod") {
        const first = rCallArgs(node)[0]?.childForFieldName("value");
        return first?.type === "string" ? (rStringContent(first) ?? "") : "";
    }
    for (const child of node.namedChildren) {
        const found = findUseMethodArg(child);
        if (found !== undefined)
            return found;
    }
    return undefined;
}

function collectRGenerics(root) {
    const generics = new Set();
    const visitRNode = (node) => {
        let fnDef = null;
        let ownName = null;
        if (node.type === "binary_operator") {
            const op = node.childForFieldName("operator")?.text;
            const lhs = node.childForFieldName("lhs");
            const rhs = node.childForFieldName("rhs");
            if (op && R_ASSIGN_OPS.has(op) && lhs?.type === "identifier" && rhs?.type === "function_definition") {
                fnDef = rhs;
                ownName = lhs.text;
            }
        }
        else if (node.type === "function_definition") {
            const body = node.childForFieldName("body");
            if (body?.type === "binary_operator") {
                const op = body.childForFieldName("operator")?.text;
                const rhs = body.childForFieldName("rhs");
                if (op && R_RIGHT_ASSIGN_OPS.has(op) && rhs?.type === "identifier") {
                    fnDef = node;
                    ownName = rhs.text;
                }
            }
        }
        if (fnDef && ownName) {
            const arg = findUseMethodArg(fnDef.childForFieldName("body"));
            if (arg !== undefined)
                generics.add(arg || ownName);
        }
        for (const child of node.namedChildren)
            visitRNode(child);
    };
    visitRNode(root);
    return generics;
}

function rInferExprType(expr, enclosingClass) {
    if (!expr)
        return null;
    if (expr.type === "identifier" && expr.text === "self" && enclosingClass)
        return enclosingClass;
    if (expr.type === "call") {
        const fn = expr.childForFieldName("function");
        if (fn?.type === "extract_operator" && fn.childForFieldName("rhs")?.text === "new") {
            const lhs = fn.childForFieldName("lhs");
            if (lhs?.type === "identifier")
                return lhs.text;
        }
    }
    return null;
}

function rInferReturnTypeFromBody(bodyNode, enclosingClass) {
    if (!bodyNode)
        return null;
    if (bodyNode.type === "braced_expression") {
        const last = bodyNode.namedChildren.at(-1);
        if (last) {
            const t = rInferExprType(last, enclosingClass);
            if (t)
                return t;
        }
    }
    const direct = rInferExprType(bodyNode, enclosingClass);
    if (direct)
        return direct;
    let found = null;
    const visit = (n) => {
        if (!n || n.type === "function_definition")
            return;
        if (n.type === "call" && rCalleeName(n) === "return") {
            const val = rCallArgs(n)[0]?.childForFieldName("value");
            const t = rInferExprType(val, enclosingClass);
            if (t)
                found = t;
            return;
        }
        for (const c of n.namedChildren ?? [])
            visit(c);
    };
    visit(bodyNode);
    return found;
}

function recordRBinaryOpExtras(node, scopePath, enclosingClass, ctx, state) {
    const op = node.childForFieldName("operator")?.text;
    const lhs = node.childForFieldName("lhs");
    const rhs = node.childForFieldName("rhs");
    if (!op || !R_ASSIGN_OPS.has(op) || lhs?.type !== "identifier" || !rhs)
        return { nextScope: scopePath, nextCls: enclosingClass };
    if (rhs.type === "function_definition" && !enclosingClass) {
        const ret = rInferReturnTypeFromBody(rhs.childForFieldName("body"), null);
        if (ret)
            state.extraReturnTypes.set(lhs.text, ret);
    }
    else if (rhs.type === "call" && rCalleeName(rhs) !== "R6Class" && rCalleeName(rhs) !== "list") {
        const ch = buildRecvChainFromExpr(rhs, {
            ...ctx,
            scope: scopePath ? scopePath.split(".") : [],
            enclosingClass,
            extraReturnTypes: state.extraReturnTypes,
            varRecvChains: state.varRecvChains,
        }, rSpec);
        if (ch)
            state.varRecvChains.set(`${scopePath}|${lhs.text}`, ch);
    }
    const nextScope = scopePath ? `${scopePath}.${lhs.text}` : lhs.text;
    if (rhs.type === "function_definition")
        return { nextScope, nextCls: enclosingClass };
    if (rhs.type === "call" && (rCalleeName(rhs) === "R6Class" || (rCalleeName(rhs) === "list" && rIsMixinContainer(rhs))))
        return { nextScope, nextCls: lhs.text };
    return { nextScope: scopePath, nextCls: enclosingClass };
}

function visitRExtrasNode(node, scopePath, enclosingClass, ctx, state) {
    const { nextScope, nextCls } = node.type === "binary_operator"
        ? recordRBinaryOpExtras(node, scopePath, enclosingClass, ctx, state)
        : { nextScope: scopePath, nextCls: enclosingClass };
    for (const c of node.namedChildren ?? [])
        visitRExtrasNode(c, nextScope, nextCls, ctx, state);
}

function collectRExtras(root, ctx) {
    const state = {
        rGenerics: collectRGenerics(root),
        rR6Access: null,
        extraReturnTypes: new Map(),
        varRecvChains: new Map(),
    };
    visitRExtrasNode(root, "", null, ctx, state);
    return state;
}

function rCollectNodeExtras(node, desc, ctx) {
    if (desc.kind !== "function" && desc.kind !== "method")
        return {};
    const body = desc.hashNode?.childForFieldName?.("body") ?? node.childForFieldName?.("body");
    const ret = rInferReturnTypeFromBody(body, ctx.enclosingClass);
    return ret ? { returnType: ret } : {};
}

function rFunctionDescriptor(name, hashNode, body, ctx) {
    const headerEnd = body ? body.startIndex : hashNode.endIndex;
    const s3 = rS3Split(name, ctx.rGenerics);
    if (s3) {
        return {
            name: s3.generic,
            idName: `${s3.className}.${s3.generic}`,
            kind: "method",
            headerEnd,
            hashNode,
            owner: s3.className,
        };
    }
    return { name, kind: "function", headerEnd, hashNode };
}

function describeRBinaryOp(node, ctx) {
    const op = node.childForFieldName("operator")?.text;
    if (!op || !R_ASSIGN_OPS.has(op))
        return null;
    const lhs = node.childForFieldName("lhs");
    const rhs = node.childForFieldName("rhs");
    if (lhs?.type !== "identifier")
        return null;
    if (rhs?.type === "function_definition") {
        return rFunctionDescriptor(lhs.text, rhs, rhs.childForFieldName("body"), ctx);
    }
    if (rhs?.type === "call" && rCalleeName(rhs) === "R6Class") {
        return { name: lhs.text, kind: "class", headerEnd: firstParenLineEnd(ctx.source, rhs), hashNode: rhs };
    }
    if (rhs?.type === "call" && rCalleeName(rhs) === "list" && rIsMixinContainer(rhs)) {
        return { name: lhs.text, kind: "class", headerEnd: firstParenLineEnd(ctx.source, rhs), hashNode: rhs };
    }
    return null;
}

function describeRRightAssignFn(node, ctx) {
    const body = node.childForFieldName("body");
    if (body?.type !== "binary_operator")
        return null;
    const op = body.childForFieldName("operator")?.text;
    if (!op || !R_RIGHT_ASSIGN_OPS.has(op))
        return null;
    const rhs = body.childForFieldName("rhs");
    if (rhs?.type !== "identifier")
        return null;
    return rFunctionDescriptor(rhs.text, node, body.childForFieldName("lhs"), ctx);
}

function describeR6MethodArg(node) {
    const argName = node.childForFieldName("name");
    const value = node.childForFieldName("value");
    if (argName?.type !== "identifier" || value?.type !== "function_definition")
        return null;
    const body = value.childForFieldName("body");
    return {
        name: argName.text,
        kind: "method",
        headerEnd: body ? body.startIndex : value.endIndex,
        hashNode: value,
    };
}

function describeRTopLevelCall(node, ctx) {
    const callee = rCalleeName(node);
    if (callee === "setClass") {
        const first = rCallArgs(node)[0]?.childForFieldName("value");
        const name = first?.type === "string" ? rStringContent(first) : null;
        if (!name)
            return null;
        return { name, kind: "class", headerEnd: firstParenLineEnd(ctx.source, node), hashNode: node };
    }
    if (callee === "setMethod") {
        const args = rCallArgs(node);
        const generic = args[0] ? rStringContent(args[0].childForFieldName("value") ?? null) : null;
        const className = args[1] ? rStringContent(args[1].childForFieldName("value") ?? null) : null;
        const defArg = args.find((a) => a.childForFieldName("name")?.text === "definition") ?? args[2];
        const fnDef = defArg?.childForFieldName("value");
        if (!generic || !className || fnDef?.type !== "function_definition")
            return null;
        const body = fnDef.childForFieldName("body");
        return {
            name: generic,
            idName: `${className}.${generic}`,
            kind: "method",
            headerEnd: body ? body.startIndex : fnDef.endIndex,
            hashNode: fnDef,
            owner: className,
        };
    }
    return null;
}

function describeR(node, ctx) {
    if (node.type === "binary_operator")
        return describeRBinaryOp(node, ctx);
    if (node.type === "function_definition")
        return describeRRightAssignFn(node, ctx);
    if (node.type === "call")
        return describeRTopLevelCall(node, ctx);
    if (node.type === "argument" && ctx.rR6Access !== null)
        return describeR6MethodArg(node);
    return null;
}

function unwrapRChainExpr(expr) {
    if (!expr || expr.type !== "call")
        return null;
    const fn = expr.childForFieldName("function");
    if (!fn)
        return null;
    if (fn.type === "identifier")
        return { name: fn.text, viaMember: false };
    if (fn.type === "extract_operator") {
        const lhs = fn.childForFieldName("lhs");
        const rhs = fn.childForFieldName("rhs");
        if (rhs?.type !== "identifier")
            return null;
        if (rhs.text === "new" && lhs?.type === "identifier")
            return null;
        return lhs ? { name: rhs.text, viaMember: true, receiverExpr: lhs } : null;
    }
    return null;
}

function unwrapRCtorExpr(expr) {
    if (!expr || expr.type !== "call")
        return null;
    const fn = expr.childForFieldName("function");
    if (fn?.type === "extract_operator" && fn.childForFieldName("rhs")?.text === "new") {
        const lhs = fn.childForFieldName("lhs");
        if (lhs?.type === "identifier")
            return { typeName: lhs.text, typeArgs: [] };
    }
    return null;
}

function rOperatorCalleeName(fn, ctx) {
    const rhs = fn.childForFieldName("rhs");
    if (rhs?.type !== "identifier")
        return null;
    if (fn.type === "extract_operator") {
        const lhs = fn.childForFieldName("lhs");
        if (rhs.text === "new" && lhs?.type === "identifier") {
            return { name: lhs.text, viaMember: false, kinds: ["class"], siteNode: lhs };
        }
        if (lhs?.type === "identifier" && (lhs.text === "self" || lhs.text === "private")) {
            return { name: rhs.text, viaMember: true, receiver: "self", siteNode: rhs };
        }
        if (lhs?.type === "identifier" && lhs.text === "super") {
            return { name: rhs.text, viaMember: true, receiver: "super", isSuper: true, siteNode: rhs };
        }
        if (lhs?.type === "identifier") {
            return { name: rhs.text, viaMember: true, receiver: lhs.text, rBoundRecv: true, kinds: ["function", "method"], siteNode: rhs };
        }
        const recvChain = lhs ? buildRecvChainFromExpr(lhs, ctx, rSpec) : null;
        if (recvChain) {
            return { name: rhs.text, viaMember: true, recvChain, kinds: ["function", "method"], siteNode: rhs };
        }
        return { name: rhs.text, viaMember: false, kinds: ["function", "method"], siteNode: rhs };
    }
    return { name: rhs.text, viaMember: false, siteNode: rhs };
}

function rCalleeInfo(node, ctx) {
    const consumedCallee = node.type === "call" ? rCalleeName(node) : null;
    if (consumedCallee === "R6Class" || (consumedCallee === "list" && rIsMixinContainer(node)))
        return null;
    const fn = node.childForFieldName("function");
    if (!fn)
        return null;
    if (fn.type === "identifier")
        return { name: fn.text, viaMember: false, siteNode: fn };
    if (fn.type === "extract_operator" || fn.type === "namespace_operator")
        return rOperatorCalleeName(fn, ctx);
    return null;
}

export const rSpec = {
    kinds: {},
    callTypes: R_CALL_TYPES,
    isTypeDecl: (kind) => kind === "class" || kind === "struct",
    describe: describeR,
    collectImportedSymbols: () => new Map(),
    collectFileExtras: collectRExtras,
    collectNodeExtras: rCollectNodeExtras,
    deriveChildCtx: () => ({ rR6Access: null }),
    adjustUntypedCallee: (callee, recvType, recvChain) => (
        callee.rBoundRecv && !recvType && !recvChain
            ? { ...callee, viaMember: false, receiver: undefined }
            : callee
    ),
    firstClassSuperName: (node) => rR6ParentClass(node),
    extractHeritage: (node, classId, ctx) => {
        const call = node.type === "binary_operator" ? node.childForFieldName("rhs") : node;
        const callee = call?.type === "call" ? rCalleeName(call) : null;
        const edges = [];
        if (callee === "R6Class") {
            const value = rNamedArg(call, "inherit");
            if (value?.type === "identifier")
                edges.push(withSite({ source: classId, relation: "extends", name: value.text, file: ctx.rel }, value));
        }
        else if (callee === "setClass") {
            for (const name of rStringOrCVector(rNamedArg(call, "contains")))
                edges.push(withSite({ source: classId, relation: "extends", name, file: ctx.rel }, call));
        }
        return edges;
    },
    isImport: (node) => {
        if (node.type !== "call")
            return false;
        const fn = node.childForFieldName("function");
        return fn?.type === "identifier" && R_IMPORT_CALLS.has(fn.text);
    },
    emitImportEdges: (node, ctx, edges) => {
        const value = rCallArgs(node)[0]?.childForFieldName("value") ?? null;
        const spec = value?.type === "identifier" ? value.text : rStringContent(value);
        if (spec)
            edges.push(withSite({ source: ctx.rel, relation: "imports", specifier: spec, file: ctx.rel }, node));
    },
    handleCustomWalk: (node, ctx, out, edges, minted) => {
        if (ctx.enclosingKind !== "class" || ctx.rR6Access !== null || node.type !== "argument")
            return false;
        const argName = node.childForFieldName("name");
        const value = node.childForFieldName("value");
        if (
            argName?.type !== "identifier" ||
            (argName.text !== "public" && argName.text !== "private" && argName.text !== "active") ||
            value?.type !== "call" ||
            rCalleeName(value) !== "list"
        ) {
            return false;
        }
        const access = argName.text;
        for (const entry of rCallArgs(value))
            ctx.walkFn(entry, { ...ctx, rR6Access: access }, out, edges, minted);
        return true;
    },
    calleeName: rCalleeInfo,
    unwrapChainExpr: unwrapRChainExpr,
    unwrapCtorExpr: unwrapRCtorExpr,
    receiverExprName: (expr) => (expr?.type === "identifier" ? expr.text : null),
};
