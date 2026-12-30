/** How Luau names, types, metatables, barrels, and calls things. */
import { posix } from "node:path";
import { compareUtf16, pushMap } from "../../util/paths.js";
import {
    extractAccessChain,
    extractLuauAssignmentVars,
    extractStringLiteral,
    findFnReturnTypeNode,
    isChunkReturnedFunction,
    isInitLuau,
    isInsideRequireCall,
    unwrapExpr,
    unwrapFunctionDef,
    unwrapTableConstructor,
} from "../luau/ast-utils.js";
import { readLuaurcAliases, readPackageManagerAliases, readRojoMounts, resolveLuauSpecifier } from "../luau/config.js";
import { LUAU_GLOBAL_BUILTINS, LUAU_PRIMITIVE_TYPES, LUAU_STDLIB_TABLES } from "../luau/normalize.js";
import { USE } from "./collect.js";
import { field, named, returnedIn } from "./nodes.js";
import { always, COMMON_MEMBERS, each, element } from "./outside.js";
import { WHOLE } from "./terms.js";

const BARREL_ROOT_SPEC = "@barrel_root";

const HIGHER_ORDER_CALL_KEYS = new Set([
    "task.spawn",
    "task.defer",
    "task.delay",
    "pcall",
    "xpcall",
    "coroutine.wrap",
    "table.sort",
]);
const HIGHER_ORDER_CALL_LEAVES = new Set(["Connect", "Once", "debounce", "throttle"]);

const BUILTINS = new Set([
    ...LUAU_STDLIB_TABLES,
    ...LUAU_PRIMITIVE_TYPES,
    "true",
    "false",
    "nil",
    "vector",
    "self",
    "script",
    "game",
    "workspace",
    "_G",
    "shared",
]);
const SKIP_GLOBAL_IDENTS = new Set([...BUILTINS, ...LUAU_GLOBAL_BUILTINS]);

const barrelRootOf = (filePath) => {
    const dir = posix.dirname(filePath);
    return dir === "." ? "" : dir.split("/")[0];
};

function metaOf(node) {
    let cur = node;
    while (cur?.parent) cur = cur.parent;
    return cur?._luauMeta ?? null;
}

const isAnyType = (node) => Boolean(node && (node.text === "any" || node.text === "unknown"));

function isChunkFnNode(node) {
    if (node?.type !== "function_definition") return false;
    let cur = node;
    while (cur.parent?.type === "parenthesized_expression" || cur.parent?.type === "cast_expression") cur = cur.parent;
    return (
        isChunkReturnedFunction(cur) ||
        (cur !== node &&
            cur.parent?.type === "expression_list" &&
            cur.parent.parent?.type === "return_statement" &&
            cur.parent.parent.parent?.type === "chunk")
    );
}

function isTypeAnnotationNode(node) {
    const p = node?.parent;
    if (!p) return false;
    if (p.type === "type_definition") return p.childForFieldName("name") !== node;
    if (p.type === "variable_list") return node.previousSibling?.type === ":";
    if (p.type === "function_declaration" || p.type === "function_definition")
        return node.previousSibling?.type === ":" && p.childForFieldName("name") !== node;
    if (p.type === "parameter") return node.previousSibling?.type === ":" || p.namedChildren[1] === node;
    if (p.type === "cast_expression") return node.previousSibling?.type === "::" || p.namedChildren[1] === node;
    return false;
}

function isInTypeContext(node) {
    for (let cur = node; cur; cur = cur.parent) {
        if (cur.type === "type_definition") return cur.childForFieldName("name") !== node;
        if (cur.type === "field_type") return cur.namedChildren[0] !== node;
        if (cur.type.endsWith("_type") || isTypeAnnotationNode(cur)) return true;
        if (cur.type === "block" || cur.type === "chunk" || cur.type === "function_call") return false;
    }
    return false;
}

function isTypeName(node) {
    const p = node?.parent;
    if (!p) return false;
    if (p.type === "field_type") return p.namedChildren[1] === node;
    if ((p.type === "object_type" || p.type === "function_type") && node.nextSibling?.type === ":") return false;
    if (p.type === "object_field_type" && p.namedChildren[0] === node && node.nextSibling?.type === ":") return false;
    if (p.type === "generic_type" && p.parent?.type === "type_definition" && p.parent.childForFieldName("name") === p)
        return false;
    return isInTypeContext(node);
}

function definitionOf(node) {
    if (node.type === "function_declaration") return node.parent?.type === "local_declaration" ? node.parent : node;
    if (node.type !== "function_definition") return node;
    let cur = node;
    while (cur.parent?.type === "parenthesized_expression" || cur.parent?.type === "cast_expression") cur = cur.parent;
    if (cur.parent?.type === "arguments" && cur.parent.parent?.type === "function_call") {
        const call = cur.parent.parent;
        if (unwrapFunctionDef(call) === node) cur = call;
    }
    const p = cur.parent;
    if (p?.type === "field") return p;
    if (p?.type === "expression_list" && p.parent?.type === "assignment_statement") {
        const stmt = p.parent;
        return stmt.parent?.type === "variable_declaration" ? stmt.parent : stmt;
    }
    return node;
}

function labelChain(node, declare) {
    if (!node) return;
    if (node.type === "identifier") {
        declare.label(node);
        return;
    }
    if (node.type === "dot_index_expression" || node.type === "method_index_expression") {
        labelChain(field(node, "table"), declare);
        declare.label(field(node, "field") ?? field(node, "method"));
    }
}

function recordDefType(suffix, valueFn, declare) {
    if (suffix === undefined) return;
    const modScope = declare.collector.scopes[0];
    (modScope.exports ??= []).push({ name: "", value: () => null, type: { suffix, value: valueFn } });
}

function findTableFieldValue(tblNode, keyName) {
    if (!tblNode) return null;
    for (const f of named(tblNode)) {
        if (f.type !== "field") continue;
        const info = tableFieldKey(field(f, "name"));
        if (info.kind === "key" && info.key === keyName) return field(f, "value");
    }
    return null;
}

function declareMemberChain(lhs, rhsValue, declare, rhsNode = null) {
    if (lhs?.type !== "dot_index_expression" && lhs?.type !== "method_index_expression") return;
    const tbl = field(lhs, "table"),
        key = field(lhs, "field") ?? field(lhs, "method");
    if (!tbl || !key) return;
    if (tbl.type === "identifier") {
        // Skip self-referential `M.__index = M` so closed tables do not capture an empty `{}` before methods attach.
        if (key.text === "__index") {
            const unwRhs = unwrapExpr(rhsNode);
            if (unwRhs?.type === "identifier" && unwRhs.text === tbl.text) {
                const known = declare.known(tbl);
                if (known) known._hasSelfIndex = true;
                return;
            }
        }
        const known = declare.known(tbl);
        known?._nestedMembers?.delete(key.text);
        declare.member(tbl, key.text, rhsValue);
        return;
    }
    if (tbl.type === "dot_index_expression") {
        const root = field(tbl, "table"),
            mid = field(tbl, "field");
        if (root?.type !== "identifier" || !mid) return;
        const known = declare.known(root);
        if (!known || known.isTyped) return;
        const nested = (known._nestedMembers ??= new Map());
        const existing = nested.get(mid.text);
        if (existing) {
            existing.entries.push([key.text, rhsValue]);
            return;
        }
        const prevIdx = known.members ? known.members.findLastIndex(([k]) => k === mid.text) : -1;
        let initFn = prevIdx >= 0 ? known.members[prevIdx][1] : null;
        if (!initFn && known._initTable) {
            const fieldVal = findTableFieldValue(known._initTable, mid.text);
            if (fieldVal) initFn = (t) => t.of(fieldVal);
        }
        const group = { initFn, entries: [[key.text, rhsValue]] };
        nested.set(mid.text, group);
        const combined = (t) => t.extended(group.initFn ? group.initFn(t) : t.object([], 2), group.entries, true);
        if (prevIdx >= 0) known.members[prevIdx][1] = combined;
        else declare.member(root, mid.text, combined);
    }
}

function isHigherOrderCall(callNode) {
    const chain = extractAccessChain(unwrapExpr(field(callNode, "name")));
    if (!chain?.length) return false;
    return HIGHER_ORDER_CALL_KEYS.has(chain.join(".")) || HIGHER_ORDER_CALL_LEAVES.has(chain.at(-1));
}

function isCastWrappedCalleeTable(castNode) {
    let cur = castNode;
    while (cur.parent?.type === "parenthesized_expression" || cur.parent?.type === "cast_expression") {
        if (cur.parent.type === "cast_expression" && cur.parent.namedChildren[0] !== cur) break;
        cur = cur.parent;
    }
    const p = cur.parent;
    if ((p?.type === "dot_index_expression" || p?.type === "method_index_expression") && field(p, "table") === cur)
        return true;
    return p?.type === "function_call" && unwrapExpr(field(p, "name")) === cur;
}

function taker(call, t, skipArg = null) {
    const args = named(field(call, "arguments")),
        fn = t.of(field(call, "name"));
    return args.length
        ? t.given(
              fn,
              args.map((arg) => (arg === skipArg ? null : t.of(arg))),
          )
        : fn;
}

function parameterOf(fnNode, at, t) {
    let cur = fnNode;
    while (cur.parent?.type === "parenthesized_expression" || cur.parent?.type === "cast_expression") cur = cur.parent;
    if (cur.parent?.type !== "arguments" || cur.parent.parent?.type !== "function_call") return null;
    const args = named(cur.parent);
    return t.parameter(taker(cur.parent.parent, t, cur), args.indexOf(cur), at);
}

function recordSelfCastForMetatable(args, explicitTypeNode, declare) {
    if (args.length < 2) return;
    const mt = unwrapExpr(args[1]);
    if (mt?.type !== "identifier") return;
    const mtBind = declare.known(mt);
    if (!mtBind || mtBind.isAlias || !mtBind._plainTable) return;
    let castType = explicitTypeNode && !isAnyType(explicitTypeNode) ? explicitTypeNode : extractCastType(args[0]);
    if (!castType) {
        const targetIdent = unwrapExpr(args[0]);
        if (targetIdent?.type === "identifier") {
            const targetBind = declare.known(targetIdent);
            if (targetBind?.isTyped && targetBind._typeNode && !isAnyType(targetBind._typeNode))
                castType = targetBind._typeNode;
        }
    }
    if (!castType || isAnyType(castType)) return;
    if (castType.type === "object_type" || castType.type === "identifier")
        (mtBind._selfCastTypes ??= []).push(castType);
}

function bindSelfForMethod(tableNode, declare) {
    if (!tableNode) return;
    const known = tableNode.type === "identifier" ? declare.known(tableNode) : null;
    const modScope = declare.collector.scopes[0];
    const val = (t) => {
        const base = known?.suffix !== undefined ? t.add(["self", known.suffix, 1]) : t.of(tableNode);
        if (tableNode.type !== "identifier") return base;
        const extras = [];
        const typeBind = t.lookup(tableNode.text, tableNode.scope, tableNode.startIndex, { isType: true });
        if (
            typeBind?.kind === "class" &&
            typeBind.suffix !== undefined &&
            modScope._safeSelfTypes?.has(typeBind.suffix)
        )
            extras.push(t.instance(t.def(typeBind.suffix, true)));
        if (known?._hasSelfIndex && known._selfCastTypes?.length) {
            for (const castNode of known._selfCastTypes) {
                if (castNode.type === "object_type") {
                    extras.push(t.type(castNode));
                } else if (castNode.type === "identifier" && castNode.scope) {
                    const tb = t.lookup(castNode.text, castNode.scope, castNode.startIndex, { isType: true });
                    if (tb?.kind === "class" && tb.suffix !== undefined && modScope._safeSelfTypes?.has(tb.suffix))
                        extras.push(t.instance(t.def(tb.suffix, true)));
                }
            }
        }
        return extras.length ? t.any([base, ...extras]) : base;
    };
    declare.scope.bind("self", { start: 0, scope: declare.scope, isTyped: true, value: val });
}

function declareTypeParams(listNode, declare) {
    for (const tp of named(listNode)) {
        if (tp.type === "identifier") declare.typeParameter(tp);
    }
}

function declareFunctionDecl(node, declare) {
    const gen = node.namedChildren.find((c) => c.type === "generic_type_list");
    if (gen) declareTypeParams(gen, declare);
    const name = field(node, "name");
    if (name?.type === "method_index_expression") {
        labelChain(name, declare);
        bindSelfForMethod(field(name, "table"), declare);
        declareMemberChain(name, (t) => t.definition(node), declare);
    } else if (name?.type === "dot_index_expression") {
        labelChain(name, declare);
        declareMemberChain(name, (t) => t.definition(node), declare);
    }
}

function declareFunctionDef(node, declare) {
    const gen = node.namedChildren.find((c) => c.type === "generic_type_list");
    if (gen) declareTypeParams(gen, declare);
    if (isChunkFnNode(node) && metaOf(node)?.chunkParam) declare.scope._isChunkFn = true;
}

function declareParameters(node, declare) {
    const { scope } = declare,
        params = named(node);
    params.forEach((p, idx) => {
        if (p.type === "vararg_expression") return;
        const nameNode = p.type === "identifier" ? p : (field(p, "name") ?? p.namedChildren[0]);
        const typeNode = p.type === "parameter" ? p.namedChildren[1] : null;
        if (!nameNode || nameNode.type !== "identifier") return;
        if (idx === 0 && scope._isChunkFn && !typeNode) {
            declare.variable(nameNode, (t) => t.module(BARREL_ROOT_SPEC, WHOLE), { isTyped: true, isAlias: true });
            scope.params.push(() => null);
            return;
        }
        const typed = Boolean(typeNode && !isAnyType(typeNode));
        const val = (t) => (typed ? t.type(typeNode) : parameterOf(scope.node, idx, t));
        declare.parameter(nameNode, val, { isTyped: typed });
    });
}

function rhsTermAt(exprs, i, totalVars, t) {
    if (!exprs.length) return null;
    if (i < exprs.length) {
        if (i === exprs.length - 1 && totalVars > exprs.length) return t.at(t.of(exprs[i]), 0);
        return t.of(exprs[i]);
    }
    return t.at(t.of(exprs.at(-1)), i - (exprs.length - 1));
}

function plainTableConstructor(rhs) {
    const unw = unwrapExpr(rhs);
    if (!unw) return null;
    if (unw.type === "table_constructor") return unw;
    if (unw.type === "function_call") {
        const ch = extractAccessChain(unwrapExpr(field(unw, "name")));
        if (ch?.length === 2 && ch[0] === "table" && (ch[1] === "freeze" || ch[1] === "clone")) {
            const inner = unwrapExpr(named(field(unw, "arguments"))[0]);
            if (inner?.type === "table_constructor") return inner;
        }
    }
    return null;
}

function assignBindingInfo(exprs, i, totalVars, typeNode, meta, isTopLevel, lhsName = null) {
    const rhs = exprs[i] ?? null,
        unwRhs = unwrapExpr(rhs);
    const unwExpr0 = exprs.length === 1 ? unwrapExpr(exprs[0]) : null;
    const isPcallReq = i === 1 && totalVars >= 2 && Boolean(unwExpr0 && meta?.requireSpecs?.has(unwExpr0.id));
    const isDirectReq = Boolean(unwRhs && meta?.requireSpecs?.has(unwRhs.id));
    const isAnyCastReq =
        isDirectReq &&
        Boolean(typeNode && isAnyType(typeNode)) &&
        unwRhs.type === "function_call" &&
        unwrapExpr(field(unwRhs, "name")) !== field(unwRhs, "name");
    const hasConcreteType = Boolean(typeNode && !isAnyType(typeNode));
    const initTable = unwrapTableConstructor(rhs);
    const plainTable = plainTableConstructor(rhs);
    const isTypedTableInit =
        isTopLevel &&
        hasConcreteType &&
        unwrapExpr(rhs)?.type === "table_constructor" &&
        Boolean(lhsName && lhsName === meta?.returnedTable);
    const valFn = isAnyCastReq
        ? () => null
        : isTypedTableInit
          ? (t) => t.any([t.of(rhs), t.type(typeNode)])
          : hasConcreteType
            ? (t) => t.type(typeNode)
            : (t) => rhsTermAt(exprs, i, totalVars, t);
    return {
        rhs,
        valFn,
        isTyped: hasConcreteType && !isTypedTableInit,
        isReq: (isDirectReq && !isAnyCastReq) || isPcallReq,
        initTable,
        plainTable,
    };
}

function attachLocalAssignmentMeta(lhs, rhs, typeNode, initTable, plainTable, declare) {
    const hasType = Boolean(typeNode && !isAnyType(typeNode));
    if (initTable || plainTable || hasType) {
        const bound = declare.scopeOf(lhs.text).names.get(lhs.text)?.at(-1);
        if (bound) {
            if (initTable) bound._initTable = initTable;
            if (plainTable) bound._plainTable = plainTable;
            if (hasType) bound._typeNode = typeNode;
        }
    }
    const unwRhs = hasType ? unwrapExpr(rhs) : null;
    if (unwRhs?.type === "function_call" && unwrapExpr(field(unwRhs, "name"))?.text === "setmetatable")
        recordSelfCastForMetatable(named(field(unwRhs, "arguments")), typeNode, declare);
}

function declareAssignment(node, declare) {
    const varsNode = node.namedChildren[0],
        exprsNode = node.namedChildren[1];
    if (varsNode?.type !== "variable_list") return;
    const vars = extractLuauAssignmentVars(varsNode),
        exprs = named(exprsNode),
        isLocal = node.parent?.type === "variable_declaration",
        isTopLevel = isLocal && node.parent?.parent?.type === "chunk",
        meta = metaOf(node);
    for (let i = 0; i < vars.length; i++) {
        const { node: lhs, typeNode } = vars[i];
        if (!lhs) continue;
        const { rhs, valFn, isTyped, isReq, initTable, plainTable } = assignBindingInfo(
            exprs,
            i,
            vars.length,
            typeNode,
            meta,
            isTopLevel,
            lhs.type === "identifier" ? lhs.text : null,
        );
        if (lhs.type === "identifier") {
            const opts = { isTyped, isAlias: isReq, after: node };
            if (isLocal) {
                declare.variable(lhs, valFn, opts);
                attachLocalAssignmentMeta(lhs, rhs, typeNode, initTable, plainTable, declare);
            } else declare.assign(lhs, valFn, opts);
        } else if (lhs.type === "dot_index_expression") {
            labelChain(lhs, declare);
            const defSuffix = i === 0 ? declare.suffixOf(node) : undefined;
            if (defSuffix !== undefined) {
                declareMemberChain(lhs, (t) => t.def(defSuffix), declare, rhs);
                if (!unwrapFunctionDef(rhs)) recordDefType(defSuffix, valFn, declare);
            } else {
                declareMemberChain(lhs, valFn, declare, rhs);
            }
        }
    }
}

function declareVariableDecl(node, declare) {
    const first = node.namedChildren[0];
    if (first?.type !== "variable_list") return;
    for (const { node: lhs, typeNode } of extractLuauAssignmentVars(first)) {
        if (lhs?.type !== "identifier") continue;
        const hasConcreteType = Boolean(typeNode && !isAnyType(typeNode));
        declare.variable(lhs, hasConcreteType ? (t) => t.type(typeNode) : () => null, {
            isTyped: hasConcreteType,
            after: node,
        });
    }
}

function declareForGeneric(node, declare) {
    const varsNode = node.namedChildren[0],
        exprsNode = node.namedChildren[1];
    if (varsNode?.type !== "variable_list") return;
    const vars = extractLuauAssignmentVars(varsNode),
        exprs = named(exprsNode),
        iter0 = unwrapExpr(exprs[0]);
    let targetExpr = iter0;
    if (iter0?.type === "function_call") {
        const fn = unwrapExpr(field(iter0, "name"))?.text;
        if (fn === "ipairs" || fn === "pairs") targetExpr = named(field(iter0, "arguments"))[0] ?? null;
    } else if (iter0?.type === "identifier" && iter0.text === "next" && exprs[1]) {
        targetExpr = exprs[1];
    }
    for (let i = 0; i < vars.length; i++) {
        const { node: lhs, typeNode } = vars[i];
        if (lhs?.type !== "identifier") continue;
        const hasType = Boolean(typeNode && !isAnyType(typeNode));
        const val = hasType
            ? (t) => t.type(typeNode)
            : vars.length === 1 || i === 1
              ? (t) => (targetExpr ? t.item(t.of(targetExpr)) : null)
              : (t) => t.literal();
        declare.variable(lhs, val, { isTyped: hasType, after: node });
    }
}

function declareTypeDef(node, declare) {
    const name = field(node, "name"),
        rhs = node.namedChildren[1];
    if (name?.type === "generic_type") {
        const [base, ...params] = named(name);
        if (base) declare.label(base);
        for (const tp of params) if (tp.type === "identifier") declare.typeParameter(tp);
    } else if (name) {
        declare.label(name);
    }
    if (rhs) {
        declare.alias((t) => t.of(rhs));
        const isSafeSelf =
            rhs.type === "object_type" ||
            (rhs.type === "identifier" && Boolean(metaOf(node)?.typeofExprs?.has(rhs.text)));
        if (isSafeSelf && declare.scope.suffix !== undefined)
            (declare.collector.scopes[0]._safeSelfTypes ??= new Set()).add(declare.scope.suffix);
    }
    if (node.text.trimStart().startsWith("export ")) {
        const exportedName = (name?.type === "generic_type" ? name.namedChildren[0] : name)?.text;
        const suffix = declare.scope.suffix;
        if (exportedName && suffix !== undefined) {
            const modScope = declare.collector.scopes[0];
            (modScope.exports ??= []).push({ name: exportedName, value: (t) => t.def(suffix) });
        }
    }
}

function declareObjectOrFnTypeLabels(node, declare) {
    for (const ch of named(node)) {
        if (ch.type === "identifier" && ch.nextSibling?.type === ":") declare.label(ch);
    }
}

function declareField(node, declare) {
    const nameNode = field(node, "name"),
        valNode = field(node, "value");
    if (nameNode?.type === "identifier") declare.label(nameNode);
    const suffix = declare.suffixOf(node);
    if (suffix === undefined || unwrapFunctionDef(valNode)) return;
    const meta = metaOf(node);
    if (meta?.reexportFieldStarts?.has(node.startIndex)) {
        labelChain(valNode, declare);
        recordDefType(suffix, (t) => t.call(t.of(valNode)), declare);
    } else if (valNode) {
        recordDefType(suffix, (t) => t.of(valNode), declare);
    }
}

function declareReturnStmt(node, declare) {
    if (node.parent?.type !== "chunk") return;
    const expr = named(node.namedChildren[0])[0];
    if (!expr) return;
    declare.export(WHOLE, (t) => t.of(expr) ?? t.object([], 2));
    const unw = unwrapExpr(expr);
    if (unw?.type === "identifier") declare.label(unw);
}

function declareDotIndex(node, declare) {
    if (isInsideRequireCall(node)) return;
    const p = node.parent,
        fld = field(node, "field");
    if (!fld || p?.type !== "arguments" || p.parent?.type !== "function_call") return;
    declare.label(fld);
    if (isHigherOrderCall(p.parent)) {
        declare.use(fld, (t) => t.of(node), { isCall: true });
    } else {
        declare.use(fld, (t) => t.of(node), { useFlags: USE.VALUE_ONLY });
    }
}

function declareFunctionCall(node, declare) {
    const callee = unwrapExpr(field(node, "name")),
        args = named(field(node, "arguments"));
    const spec = callee?.type === "function_call" ? metaOf(node)?.requireSpecs?.get(callee.id) : null;
    if (spec) {
        const rawInnerName = field(callee, "name");
        const isParenRequire = rawInnerName && unwrapExpr(rawInnerName) !== rawInnerName;
        if (node.parent?.type === "chunk" && !isParenRequire) {
            declare.use(callee, (t) => t.module(spec, WHOLE), { isCall: true, count: args.length });
        }
        return;
    }
    if (callee?.type === "identifier" && callee.text === "setmetatable" && args.length >= 2) {
        recordSelfCastForMetatable(args, null, declare);
        if (node.parent?.type === "block") {
            const targetIdent = unwrapExpr(args[0]);
            if (targetIdent?.type !== "identifier") return;
            const known = declare.known(targetIdent);
            if (!known || known.isTyped || known.isDefinition || known.scope !== declare.scope) return;
            declare.assign(targetIdent, (t) => setmetatableTerm(args, t), { after: node });
        }
    }
}

function declareIdentifier(node, declare) {
    if (declare.collector.declared.has(node) || isInsideRequireCall(node)) return;
    const meta = metaOf(node);
    if (meta?.reexportIdentStarts?.has(node.startIndex) || meta?.typeofExprs?.has(node.text)) {
        declare.label(node);
        return;
    }
    if (isInTypeContext(node)) return;
    if (node.text === meta?.returnedTable) {
        const own = declare.collector.lookup(node.text, node.scope, node.startIndex, { isNarrowed: false });
        if (own && own.suffix === meta.returnedTable && !own.isDefinition) {
            declare.label(node);
            return;
        }
    }
    const p = node.parent;
    if (p?.type === "arguments" && p.parent?.type === "function_call") {
        if (SKIP_GLOBAL_IDENTS.has(node.text)) return;
        const binding = declare.collector.lookup(node.text, node.scope, node.startIndex, { isNarrowed: false });
        if (!binding || declare.collector.isLocal(binding)) return;
        declare.label(node);
        declare.use(node, (t) => t.of(node), { useFlags: USE.CALL_IF_FN });
        return;
    }
    if (p?.type === "function_call" && unwrapExpr(field(p, "name")) === node) return;
    if (p?.type === "dot_index_expression" || p?.type === "method_index_expression") return;
    if (SKIP_GLOBAL_IDENTS.has(node.text)) return;
    const binding = declare.collector.lookup(node.text, node.scope, node.startIndex, { isNarrowed: false });
    if (binding?.isDefinition && binding.kind === "function" && binding.suffix !== undefined) {
        declare.label(node);
        declare.use(node, (t) => t.def(binding.suffix), { isCall: true });
    }
}

function tableFieldKey(nameNode) {
    if (!nameNode) return { kind: "elem" };
    if (nameNode.type === "identifier") return { kind: "key", key: nameNode.text };
    const str = extractStringLiteral(nameNode);
    if (str) return { kind: "key", key: str };
    return { kind: nameNode.type === "number" ? "elem" : "computed" };
}

function tableEntries(tblNode, t) {
    const entries = [],
        elems = [];
    let hasComputed = false;
    for (const f of named(tblNode)) {
        if (f.type !== "field") continue;
        const defSuffix = t.definitions.byDeclaration.get(f);
        const valTerm = defSuffix !== undefined ? t.def(defSuffix) : t.of(field(f, "value"));
        const info = tableFieldKey(field(f, "name"));
        if (info.kind === "key") entries.push([info.key, valTerm]);
        else {
            if (info.kind === "computed") hasComputed = true;
            if (valTerm != null) elems.push(valTerm);
        }
    }
    return { entries, elems, hasComputed };
}

function tableConstructorTerm(node, t) {
    const { entries, elems, hasComputed } = tableEntries(node, t);
    if (!entries.length && elems.length) return t.with(t.literal("array"), [t.any(elems)]);
    return t.object(entries, hasComputed ? 1 : 2);
}

function extractCastType(node) {
    let cur = node;
    while (cur?.type === "parenthesized_expression") cur = cur.namedChildren[0];
    return cur?.type === "cast_expression" ? cur.namedChildren[1] : null;
}

function attachOuterContext(node, scope, startIndex, outerMeta) {
    let root = node;
    while (root.parent) root = root.parent;
    root._luauMeta = outerMeta;
    const stack = [node];
    while (stack.length) {
        const cur = stack.pop();
        cur.scope = scope;
        cur._outerPos = startIndex;
        for (const ch of cur.namedChildren) stack.push(ch);
    }
}

function metatableProtoTerm(mt, t) {
    const unwMt = unwrapExpr(mt);
    if (unwMt?.type === "table_constructor") {
        const idxVal = findTableFieldValue(unwMt, "__index");
        return idxVal ? t.known(t.of(idxVal)) : null;
    }
    const mtTerm = t.of(mt);
    if (unwMt?.type === "identifier") {
        const mtBind = t.lookup(unwMt.text, unwMt.scope, unwMt._outerPos ?? unwMt.startIndex, { isNarrowed: false });
        if (mtBind && !mtBind.isAlias && mtBind._plainTable) {
            if (mtBind._hasSelfIndex) return mtTerm;
            const hasExplicitIndex =
                Boolean(findTableFieldValue(mtBind._plainTable, "__index")) ||
                Boolean(mtBind.members?.some(([k]) => k === "__index"));
            return hasExplicitIndex ? t.known(t.get(mtTerm, "__index")) : null;
        }
    }
    return t.otherwise(t.known(t.get(mtTerm, "__index")), mtTerm);
}

function setmetatableTerm(args, t) {
    const [target, mt] = args;
    if (!mt) return t.of(target);
    const proto = metatableProtoTerm(mt, t);
    const castType = extractCastType(target);
    const castTerm = castType && !isAnyType(castType) ? t.type(castType) : null;
    const base = proto != null && castTerm != null ? t.any([proto, castTerm]) : (proto ?? castTerm);
    const unwTarget = unwrapExpr(target);
    if (unwTarget?.type === "table_constructor") {
        if (base == null) return tableConstructorTerm(unwTarget, t);
        const { entries } = tableEntries(unwTarget, t);
        return entries.length
            ? t.extended(
                  base,
                  entries.map(([k, v]) => [k, () => v]),
                  true,
              )
            : base;
    }
    const targetTerm = unwTarget ? t.of(unwTarget) : null;
    return base != null && targetTerm != null ? t.any([base, targetTerm]) : (base ?? targetTerm);
}

function functionCallTerm(node, t) {
    const meta = metaOf(node);
    const callee = unwrapExpr(field(node, "name")),
        args = named(field(node, "arguments"));
    if (!callee) return null;
    const spec = meta?.requireSpecsByNode?.get(node) ?? meta?.requireSpecs?.get(node.id);
    if (callee.type === "identifier") {
        if (callee.text === "setmetatable") return setmetatableTerm(args, t);
        if (callee.text === "pcall" && args[0]) {
            if (spec) return t.tuple([t.literal(), t.module(spec, WHOLE)]);
            return t.tuple([t.literal(), t.call(t.of(args[0]), Math.max(0, args.length - 1))]);
        }
        if (callee.text === "xpcall" && args[0]) {
            if (spec) return t.tuple([t.literal(), t.module(spec, WHOLE)]);
            return t.tuple([t.literal(), t.call(t.of(args[0]), Math.max(0, args.length - 2))]);
        }
    }
    if (spec) return t.module(spec, WHOLE);
    if (callee.type === "dot_index_expression") {
        const ch = extractAccessChain(callee);
        if (ch?.length === 2 && ch[0] === "table" && (ch[1] === "freeze" || ch[1] === "clone") && args[0])
            return t.of(args[0]);
    }
    return t.call(
        t.given(
            t.of(callee),
            args.map((a) => t.of(a)),
        ),
        args.length,
    );
}

function objectTypeTerm(node, t) {
    const kids = named(node);
    if (kids.length === 1 && kids[0].type !== "object_field_type" && kids[0].nextSibling?.type !== ":")
        return t.with(t.literal("array"), [t.type(kids[0])]);
    const entries = [],
        indexVals = [];
    for (let i = 0; i < kids.length; i++) {
        const ch = kids[i];
        if (ch.type === "object_field_type") {
            const val = kids[i + 1];
            if (val) {
                indexVals.push(t.type(val));
                i++;
            }
        } else if (ch.type === "identifier" && ch.nextSibling?.type === ":") {
            const val = kids[i + 1];
            if (val) {
                entries.push([ch.text, t.type(val)]);
                i++;
            }
        }
    }
    const obj = entries.length ? t.object(entries, indexVals.length ? 1 : 2) : null;
    const map = indexVals.length ? t.with(t.literal("map"), [t.literal(), t.any(indexVals)]) : null;
    return obj && map ? t.any([obj, map]) : (obj ?? map ?? t.object([], 2));
}

function functionTypeTerm(node, t) {
    const kids = named(node);
    if (!kids.length) return null;
    const ret = kids.at(-1),
        params = [];
    for (let i = 0; i < kids.length - 1; i++) {
        const ch = kids[i];
        if (ch.type === "identifier" && ch.nextSibling?.type === ":") continue;
        params.push(t.type(ch));
    }
    return t.function(params, t.type(ret));
}

function genericTypeTerm(node, t) {
    const [base, ...args] = named(node);
    if (!base) return null;
    const argTerms = args.map((a) => t.of(a));
    if (base.type === "intersection_type") {
        const branches = named(base);
        const last = branches.at(-1);
        return t.any([...branches.slice(0, -1).map((b) => t.of(b)), last ? t.with(t.of(last), argTerms) : null]);
    }
    return t.with(t.of(base), argTerms);
}

function binaryExprTerm(node, t) {
    const left = field(node, "left"),
        right = field(node, "right");
    const op = node.children.find((c) => !c.isNamed && c.startIndex >= (left?.endIndex ?? 0))?.text;
    if (op === "or") return t.any([t.of(left), t.of(right)]);
    if (op === "and") return t.of(right);
    return t.literal();
}

function ifExprTerm(node, t) {
    const branches = [field(node, "consequence")];
    for (const ch of named(node)) {
        if (ch.type === "elseif_clause" || ch.type === "else_clause") branches.push(field(ch, "consequence"));
    }
    return t.any(branches.map((b) => t.of(b)));
}

function castExprTerm(node, t) {
    const [expr, typeNode] = named(node);
    if (!typeNode || isAnyType(typeNode)) return t.of(expr);
    const unw = unwrapExpr(expr);
    const isCtorLike =
        unw?.type === "table_constructor" ||
        (unw?.type === "function_call" && unwrapExpr(field(unw, "name"))?.text === "setmetatable");
    return isCtorLike ? t.any([t.of(expr), t.type(typeNode)]) : t.type(typeNode);
}

function prepareRepository(repo) {
    const allDirs = new Set(),
        barrelInstancePaths = new Map(),
        barrelRootByPrefix = new Map();
    const luauFileNodes = [...repo.resolution.byId.values()]
        .filter((n) => n.kind === "file" && (n.path.endsWith(".luau") || n.luauMode))
        .sort((a, b) => {
            const ar = isInitLuau(a.path) && a.path.split("/").length <= 2 ? 0 : 1,
                br = isInitLuau(b.path) && b.path.split("/").length <= 2 ? 0 : 1;
            return ar - br || a.path.length - b.path.length || compareUtf16(a.path, b.path);
        });
    for (const n of luauFileNodes) {
        allDirs.add(posix.dirname(n.path));
        const isRootInit = isInitLuau(n.path) && n.path.split("/").length <= 2;
        if (isRootInit || n.isBarrelContributor) {
            const prefix = barrelRootOf(n.path);
            if (!barrelRootByPrefix.has(prefix)) barrelRootByPrefix.set(prefix, n.path);
            for (const [k, spec] of Object.entries(n.instanceExports ?? {}))
                if (!barrelInstancePaths.has(k)) barrelInstancePaths.set(k, { fromFile: n.path, spec });
        }
    }
    const root = repo.options?.root,
        configFiles = Array.isArray(repo.options?.configFiles) ? repo.options.configFiles : null;
    const { aliases, luaurcByDir } = root
        ? readLuaurcAliases(root, allDirs, configFiles)
        : { aliases: new Map(), luaurcByDir: new Map() };
    const rojoMounts = root ? readRojoMounts(root, allDirs, configFiles) : new Map();
    if (root) {
        readPackageManagerAliases(root, allDirs, aliases, rojoMounts, configFiles);
        if (rojoMounts.primary) readPackageManagerAliases(root, allDirs, aliases, rojoMounts.primary, configFiles);
    }
    const specCache = new Map();
    const barrelMembersByRoot = new Map();
    for (const rootPath of barrelRootByPrefix.values()) {
        const rootNode = repo.resolution.byId.get(rootPath);
        if (!rootNode?.directRequireCallSpecs?.length) continue;
        for (const spec of rootNode.directRequireCallSpecs) {
            const targetPath = resolveLuauSpecifier(
                spec,
                rootPath,
                repo.resolution.byId,
                aliases,
                rojoMounts,
                barrelInstancePaths,
                luaurcByDir,
                specCache,
            );
            const targetNode = targetPath && targetPath !== rootPath ? repo.resolution.byId.get(targetPath) : null;
            if (!targetNode?.augmentsChunkParam) continue;
            let members = barrelMembersByRoot.get(rootPath);
            if (!members) barrelMembersByRoot.set(rootPath, (members = new Map()));
            for (const sym of repo.nodes(targetPath)) {
                if (
                    (sym.kind !== "function" && sym.kind !== "method") ||
                    !sym.exported ||
                    sym.inNestedFn ||
                    sym.name === targetNode.returnedSymbol
                )
                    continue;
                pushMap(members, sym.name, sym);
            }
        }
    }
    const lookupBarrelMember = (rootPath, name, prefix = "") => {
        const members = barrelMembersByRoot.get(rootPath);
        if (!members) return null;
        const key = prefix ? `${prefix}.${name}` : name;
        const exact = members.get(key);
        if (exact?.length === 1) return { node: exact[0] };
        if (exact?.length > 1) {
            const firstParty = exact.filter((s) => !s.dependency);
            if (firstParty.length === 1) return { node: firstParty[0] };
        }
        const dotPrefix = `${key}.`;
        for (const k of members.keys()) {
            if (k.startsWith(dotPrefix)) return { barrelRoot: rootPath, barrelPrefix: key, isClosed: true };
        }
        return null;
    };
    repo.luau = {
        aliases,
        luaurcByDir,
        rojoMounts,
        barrelInstancePaths,
        barrelRootByPrefix,
        barrelMembersByRoot,
        lookupBarrelMember,
        specCache,
    };
}

function resolveSpecifier(specifier, file, repo) {
    const ctx = repo.luau;
    if (!ctx) return null;
    if (specifier === BARREL_ROOT_SPEC) {
        const prefix = barrelRootOf(file.path);
        const hit =
            ctx.barrelRootByPrefix.get(prefix) ??
            ctx.barrelRootByPrefix.get("") ??
            (ctx.barrelRootByPrefix.size === 1 ? [...ctx.barrelRootByPrefix.values()][0] : null);
        return hit && hit !== file.path && repo.files.has(hit) ? hit : null;
    }
    const hit = resolveLuauSpecifier(
        specifier,
        file.path,
        repo.resolution.byId,
        ctx.aliases,
        ctx.rojoMounts,
        ctx.barrelInstancePaths,
        ctx.luaurcByDir,
        ctx.specCache,
    );
    return hit && repo.files.has(hit) ? hit : null;
}

export const luau = {
    scopes: {
        function_declaration: "function",
        function_definition: "function",
        type_definition: "class",
        block: "block",
        for_statement: "block",
    },
    names: new Set(["identifier"]),
    typeNames: true,
    separateTypes: true,
    memberOverrides: true,
    hasExports: true,
    isTypeName,
    isType: (node) => node.type === "type_definition" || node.type.endsWith("_type") || isTypeAnnotationNode(node),
    access: {
        dot_index_expression: ["table", "field"],
        method_index_expression: ["table", "method"],
        field_type: [0, 1],
    },
    canGuessMember: (node) => node.type === "method_index_expression",
    calls: { function_call: "name" },
    builtins: BUILTINS,
    outsideMembers: {
        ...COMMON_MEMBERS,
        ...each("clone freeze", (v) => v),
        ...each("remove pop", element),
    },
    definitionOf,
    nameOf(node) {
        if (node.type === "type_definition") {
            const nm = field(node, "name");
            return nm?.type === "generic_type" ? nm.namedChildren[0] : nm;
        }
        if (node.type === "function_declaration") {
            const nm = field(node, "name");
            return nm?.type === "identifier" ? nm : null;
        }
        return null;
    },
    returned: (node) => returnedIn(field(node, "body")),
    resultOf(node, t) {
        const retType = findFnReturnTypeNode(node);
        if (!retType) return null;
        const retTerm = t.type(retType);
        const body = returnedIn(field(node, "body"))
            .map((v) => t.of(v))
            .filter((term) => term != null);
        return body.length ? t.any([...body, retTerm]) : retTerm;
    },
    prepareRepository,
    resolveSpecifier,

    declare: {
        function_declaration: declareFunctionDecl,
        function_definition: declareFunctionDef,
        parameters: declareParameters,
        assignment_statement: declareAssignment,
        variable_declaration: declareVariableDecl,
        for_generic_clause: declareForGeneric,
        for_numeric_clause: (node, declare) =>
            declare.variable(field(node, "name") ?? node.namedChildren[0], (t) => t.literal(), {
                isTyped: true,
                after: node,
            }),
        type_definition: declareTypeDef,
        object_type: declareObjectOrFnTypeLabels,
        function_type: declareObjectOrFnTypeLabels,
        field_type: (node, declare) => declare.label(node.namedChildren[0]),
        cast_expression(node, declare) {
            const expr = node.namedChildren[0];
            if (expr?.type === "identifier" && isCastWrappedCalleeTable(node)) declare.label(expr);
        },
        field: declareField,
        function_call: declareFunctionCall,
        return_statement: declareReturnStmt,
        dot_index_expression: declareDotIndex,
        identifier: declareIdentifier,
    },

    terms: {
        identifier(node, t) {
            const meta = metaOf(node);
            const info = meta?.typeofExprs?.get(node.text);
            if (info?.expr) {
                if (!isInTypeContext(node)) return t.literal();
                if (!info._attached) {
                    info._attached = true;
                    const subMeta = { ...meta, requireSpecsByNode: info.requireSpecs };
                    attachOuterContext(info.expr, node.scope, node._outerPos ?? node.startIndex, subMeta);
                }
                return t.of(info.expr);
            }
            if (node._outerPos !== undefined) {
                if (isAnyType(node)) return null;
                return t.named(node.text, node.scope, node._outerPos, t.isTypeName(node), t.callOf(node), true);
            }
            return t.meant(node);
        },
        ...always("function_declaration function_definition type_definition", (node, t) => t.definition(node)),
        ...always("parenthesized_expression parenthesized_type optional_type", (node, t) =>
            t.of(node.namedChildren[0]),
        ),
        ...always("number string boolean true false nil builtin_type unary_expression", (node, t) =>
            node.type === "nil" || isAnyType(node) ? null : t.literal(),
        ),
        table_constructor: tableConstructorTerm,
        function_call: functionCallTerm,
        cast_expression: castExprTerm,
        binary_expression: binaryExprTerm,
        if_expression: ifExprTerm,
        expression_list(node, t) {
            const exprs = named(node);
            return exprs.length === 1 ? t.of(exprs[0]) : exprs.length > 1 ? t.tuple(exprs.map((e) => t.of(e))) : null;
        },
        bracket_index_expression(node, t) {
            const tbl = field(node, "table") ?? node.namedChildren[0],
                idx = field(node, "field") ?? node.namedChildren[1];
            const key = extractStringLiteral(idx);
            return key ? t.otherwise(t.get(t.of(tbl), key), t.item(t.of(tbl))) : t.item(t.of(tbl));
        },
        field_type(node, t) {
            const [mod, tn] = named(node);
            if (!mod || !tn) return null;
            return t.get(t.named(mod.text, node.scope, mod._outerPos ?? mod.startIndex, false), tn.text, true);
        },
        object_type: objectTypeTerm,
        function_type: functionTypeTerm,
        generic_type: genericTypeTerm,
        tuple_type: (node, t) => t.tuple(named(node).map((c) => t.of(c))),
        union_type: (node, t) =>
            t.any(
                named(node)
                    .filter((c) => c.text !== "nil")
                    .map((c) => t.of(c)),
            ),
        intersection_type: (node, t) => t.any(named(node).map((c) => t.of(c))),
    },
};
