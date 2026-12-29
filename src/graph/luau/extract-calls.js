import { enclosingDef, fileNode } from "../extract/ast.js";
import { formatParseTimeoutWarning } from "../parse-timeout.js";
import { parsePlain } from "../grammars.js";
import {
    evalInstancePath,
    evalLuauCallPath,
    exprContainsRequire,
    extractAccessChain,
    extractLuauAssignmentVars,
    extractParamNames,
    extractRequireSpec,
    extractStringLiteral,
    instancePathToSpec,
    isInsideNestedFunction,
    isInsideRequireCall,
    isLuauAstTypeContext,
    nodeLine,
    unwrapExpr,
    unwrapFunctionDef,
    unwrapTableConstructor,
} from "./ast-utils.js";
import {
    appendLuauDef,
    buildLuauExtractContext,
    enclosingTableContext,
    exportLuauLocalAlias,
    extractLuauQueryDefs,
    scanLuauExtraDefs,
} from "./extract-defs.js";
import {
    extractTypeofRequires,
    LUAU_CONSTRUCTOR_NAMES,
    LUAU_GLOBAL_BUILTINS,
    LUAU_STDLIB_TABLES,
    maskLuauProtectedSpans,
    normalizeLuauForParse,
} from "./normalize.js";
import {
    collectTypeAliasesAndFnReturns,
    inferExprModuleTarget,
    pushFunctionScopeTypes,
    recordAssignmentScopeTypes,
} from "./type-flow.js";

const REMOTE_CLASS_NAMES = new Set(["RemoteEvent", "BindableEvent", "RemoteFunction", "BindableFunction"]);
const REMOTE_EMIT_METHODS = new Set([
    "FireServer",
    "FireClient",
    "FireAllClients",
    "InvokeServer",
    "InvokeClient",
    "Fire",
    "Invoke",
]);
const REMOTE_SIGNAL_PROPS = new Set([
    "OnServerEvent",
    "OnClientEvent",
    "Event",
    "OnServerInvoke",
    "OnClientInvoke",
    "OnInvoke",
]);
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
const LUAU_TYPE_PARENT_TYPES = new Set([
    "union_type",
    "intersection_type",
    "optional_type",
    "object_field_type",
    "object_type",
    "function_type",
    "tuple_type",
    "parenthesized_type",
    "variadic_type",
    "type_pack",
    "array_type",
    "table_indexer_type",
]);

const lineMeta = (line) => (line ? { line } : {});

function tableHasFunctionField(tblNode) {
    if (!tblNode) return false;
    for (let i = 0; i < tblNode.namedChildCount; i++) {
        const f = tblNode.namedChild(i);
        if (f?.type === "field" && unwrapFunctionDef(f.childForFieldName("value"))) return true;
    }
    return false;
}

function appendExportedLuauValue(luauCtx, key, rawVal, siteNode, nameSiteNode) {
    if (!key || key.startsWith("__") || unwrapFunctionDef(rawVal)) return;
    const unw = unwrapExpr(rawVal);
    if (unw?.type === "identifier" && exportLuauLocalAlias(luauCtx, key, unw.text, siteNode)) return;
    if (luauCtx.defs.some((d) => !d.inNestedFn && d.name === key)) return;
    const kind = /^[A-Z][A-Z0-9_]*$/.test(key) ? "constant" : "variable";
    if (unw?.type === "identifier") {
        if (luauCtx.reqBindings.has(unw.text)) return;
        const decl = luauCtx.localValueDecls.get(unw.text);
        if (decl && key === unw.text) {
            if (appendLuauDef(luauCtx, key, kind, decl.node, true, { isMemberDef: false }))
                luauCtx.defNameAt.add(decl.nameNode.startIndex);
            return;
        }
    }
    const tbl = unwrapTableConstructor(rawVal);
    if (tbl && tableHasFunctionField(tbl)) return;
    if (appendLuauDef(luauCtx, key, kind, siteNode, true, { isMemberDef: true }) && nameSiteNode)
        luauCtx.defNameAt.add(nameSiteNode.startIndex);
}

function resolveLuauRhsModuleTarget(rawRhs, luauCtx, allowConstructor = false) {
    const rhs = unwrapExpr(rawRhs);
    if (!rhs) return null;
    if (rhs.type === "binary_expression")
        return (
            resolveLuauRhsModuleTarget(rhs.namedChild(1), luauCtx, allowConstructor) ??
            resolveLuauRhsModuleTarget(rhs.namedChild(0), luauCtx, allowConstructor)
        );
    if (rhs.type === "if_expression") {
        for (let i = 1; i < rhs.namedChildCount; i++) {
            const hit = resolveLuauRhsModuleTarget(rhs.namedChild(i), luauCtx, allowConstructor);
            if (hit) return hit;
        }
        return null;
    }
    const directSpec = extractRequireSpec(rhs, luauCtx.instancePaths, luauCtx.isBarrelTarget);
    if (directSpec) return { spec: directSpec, chain: [] };
    if (rhs.type === "identifier") {
        if (rhs.text === "script") return { spec: "@self", chain: [] };
        const b = luauCtx.reqBindings.get(rhs.text);
        if (b) return { spec: b.spec, barrel: b.barrel, chain: [...(b.chain ?? [])] };
        const inst = evalInstancePath(rhs, luauCtx.instancePaths, luauCtx.isBarrelTarget);
        return inst ? { spec: instancePathToSpec(inst), chain: [] } : null;
    }
    if (rhs.type === "dot_index_expression") {
        const tbl = rhs.childForFieldName("table"),
            fld = rhs.childForFieldName("field");
        if (!tbl || !fld) return null;
        const tblSpec = extractRequireSpec(tbl, luauCtx.instancePaths, luauCtx.isBarrelTarget);
        if (tblSpec) return { spec: tblSpec, chain: [fld.text] };
        const chain = extractAccessChain(rhs);
        if (!chain || chain.length < 2) return null;
        const b = luauCtx.reqBindings.get(chain[0]);
        if (b)
            return {
                spec: b.spec,
                barrel: b.spec ? undefined : b.barrel,
                chain: [...(b.chain ?? []), ...chain.slice(1)],
            };
        if (luauCtx.isBarrelTarget(chain[0])) return { barrel: true, chain: chain.slice(1) };
        if (luauCtx.isPrimaryTable(chain[0]) && luauCtx.submodules[chain[1]]) {
            const sm = luauCtx.submodules[chain[1]];
            return { spec: sm.spec, barrel: sm.barrel, chain: [...(sm.chain ?? []), ...chain.slice(2)] };
        }
        return null;
    }
    if (allowConstructor && rhs.type === "function_call") {
        const callee = unwrapExpr(rhs.childForFieldName("name"));
        if (callee?.type !== "dot_index_expression" && callee?.type !== "method_index_expression") return null;
        const tbl = callee.childForFieldName("table"),
            fld = callee.childForFieldName("field") ?? callee.childForFieldName("method");
        const b =
            tbl?.type === "identifier" && LUAU_CONSTRUCTOR_NAMES.has(fld?.text)
                ? luauCtx.reqBindings.get(tbl.text)
                : null;
        return b ? { spec: b.spec, barrel: b.barrel, chain: [...(b.chain ?? [])] } : null;
    }
    return null;
}

function recordLuauTableFields(tblNode, prefixChain, isBarrel, isPrimaryTarget, tblVarName, luauCtx) {
    const topLevelTable = !isInsideNestedFunction(tblNode);
    for (let i = 0; i < tblNode.namedChildCount; i++) {
        const f = tblNode.namedChild(i);
        if (f?.type !== "field") continue;
        const kNode = f.childForFieldName("name"),
            k = kNode?.text,
            v = unwrapExpr(f.childForFieldName("value"));
        if (!k || !v) continue;
        const fullKey = prefixChain.length ? `${prefixChain.join(".")}.${k}` : k;
        const aliasedFn =
            isPrimaryTarget && v.type === "identifier" ? exportLuauLocalAlias(luauCtx, fullKey, v.text, f) : false;
        const instPath = evalInstancePath(v, luauCtx.instancePaths, luauCtx.isBarrelTarget);
        if (instPath) {
            if (tblVarName) luauCtx.instancePaths.set(`${tblVarName}.${fullKey}`, instPath);
            const instSpec = instancePathToSpec(instPath);
            if (instSpec && (isPrimaryTarget || isBarrel)) luauCtx.instanceExports[fullKey] = instSpec;
        }
        const modTarget = resolveLuauRhsModuleTarget(v, luauCtx);
        if (modTarget) {
            if (isPrimaryTarget) luauCtx.submodules[fullKey] = modTarget;
            if (isBarrel) luauCtx.barrelExports[fullKey] = modTarget;
        } else {
            const subTbl = unwrapTableConstructor(v);
            if (subTbl)
                recordLuauTableFields(subTbl, [...prefixChain, k], isBarrel, isPrimaryTarget, tblVarName, luauCtx);
            if (isPrimaryTarget && topLevelTable && !prefixChain.length && !aliasedFn && !exprContainsRequire(v))
                appendExportedLuauValue(luauCtx, k, v, f, kNode);
        }
    }
}

function resolveRemoteChannelName(objChain, luauCtx) {
    if (!objChain?.length) return null;
    const head = objChain[0],
        rv = luauCtx.remoteVars.get(head);
    if (rv?.name) return `remote:${rv.name}`;
    let inst = luauCtx.instancePaths.get(objChain.join(".")) ?? luauCtx.instancePaths.get(head);
    let tailSlice = inst && !luauCtx.instancePaths.has(objChain.join(".")) ? objChain.slice(1) : [];
    if (!inst && (head === "game" || head === "script" || head === "workspace")) {
        inst =
            head === "script"
                ? { base: "script", parents: 0, parts: [] }
                : head === "workspace"
                  ? { base: "root", parents: 0, parts: ["Workspace"] }
                  : { base: "root", parents: 0, parts: [] };
        tailSlice = objChain.slice(1);
    }
    if (!inst) return null;
    const parts = [...inst.parts, ...tailSlice],
        leaf = parts[parts.length - 1];
    return leaf && !REMOTE_SIGNAL_PROPS.has(leaf) ? (inst.base === "root" ? `@root/${parts.join("/")}` : leaf) : null;
}

function scanLuauIdentAssignment(lhs, rhs, stmtNode, luauCtx) {
    const inNested = isInsideNestedFunction(stmtNode);
    const instPath = evalInstancePath(rhs, luauCtx.instancePaths, luauCtx.isBarrelTarget);
    if (instPath && (!inNested || !luauCtx.instancePaths.has(lhs.text))) luauCtx.instancePaths.set(lhs.text, instPath);
    const uw = unwrapExpr(rhs);
    if (uw?.type === "function_call") {
        const ch = extractAccessChain(unwrapExpr(uw.childForFieldName("name")));
        const cls =
            ch?.length === 2 && ch[0] === "Instance" && ch[1] === "new"
                ? extractStringLiteral(uw.childForFieldName("arguments"))
                : null;
        if (cls && REMOTE_CLASS_NAMES.has(cls)) luauCtx.remoteVars.set(lhs.text, { remoteClass: cls, name: null });
    }
    if (!inNested) {
        const modTarget = resolveLuauRhsModuleTarget(rhs, luauCtx, false);
        if (modTarget) {
            luauCtx.reqBindings.set(lhs.text, { ...modTarget, declStartIndex: lhs.startIndex });
            if (luauCtx.isGetfenvModule && !stmtNode.text.trimStart().startsWith("local ")) {
                luauCtx.submodules[lhs.text] = modTarget;
            }
        }
    }
    const tblNode = unwrapTableConstructor(rhs);
    if (tblNode) {
        if (!inNested) {
            luauCtx.localTables.add(lhs.text);
            for (let i = 0; i < tblNode.namedChildCount; i++) {
                const f = tblNode.namedChild(i);
                if (f?.type === "field" && f.childForFieldName("name")?.text === "__index") {
                    const idxVal = unwrapExpr(f.childForFieldName("value"));
                    if (idxVal?.type === "identifier") luauCtx.metatableIndex.set(lhs.text, idxVal.text);
                }
            }
        }
        recordLuauTableFields(
            tblNode,
            [],
            !inNested && (luauCtx.isBarrelTarget(lhs.text) || luauCtx.isRootInit),
            !inNested && luauCtx.isPrimaryTable(lhs.text),
            inNested ? null : lhs.text,
            luauCtx,
        );
    }
    if (!inNested && !exprContainsRequire(rhs) && !unwrapFunctionDef(rhs)) {
        const whole = stmtNode.parent?.type === "variable_declaration" ? stmtNode.parent : stmtNode;
        if (!luauCtx.localValueDecls.has(lhs.text))
            luauCtx.localValueDecls.set(lhs.text, { node: whole, nameNode: lhs });
        if (lhs.text === luauCtx.returnedTable && !luauCtx.defs.some((d) => !d.inNestedFn && d.name === lhs.text)) {
            const kind = /^[A-Z][A-Z0-9_]*$/.test(lhs.text) ? "constant" : "variable";
            if (appendLuauDef(luauCtx, lhs.text, kind, whole, true)) {
                luauCtx.defNameAt.add(lhs.startIndex);
                luauCtx.fileNode.returnedValue = lhs.text;
            }
        }
    }
}

function scanLuauMemberAssignment(lhs, rhs, stmtNode, luauCtx) {
    const lhsChain = extractAccessChain(lhs);
    if (!lhsChain || lhsChain.length < 2) return;
    if (lhsChain.length === 2 && lhsChain[1] === "Name" && luauCtx.remoteVars.has(lhsChain[0])) {
        const nm = extractStringLiteral(rhs);
        if (nm) luauCtx.remoteVars.get(lhsChain[0]).name = nm;
    }
    if (REMOTE_SIGNAL_PROPS.has(lhsChain[lhsChain.length - 1])) {
        const channel = resolveRemoteChannelName(lhsChain.slice(0, -1), luauCtx);
        if (channel) {
            const enc = enclosingDef(luauCtx.defs, stmtNode.startIndex);
            luauCtx.rawEdges.push({
                source: enc?.id ?? luauCtx.rel,
                relation: "roblox_remote_listen",
                channel,
                file: luauCtx.rel,
                ...lineMeta(nodeLine(stmtNode)),
            });
        }
    }
    const subChain = lhsChain.slice(1),
        key = subChain.join(".");
    const isBarrel = luauCtx.isBarrelTarget(lhsChain[0]),
        isPrim = luauCtx.isPrimaryTable(lhsChain[0]);
    if (key === "__index" && isPrim && unwrapExpr(rhs)?.text !== lhsChain[0]) {
        const del = resolveLuauRhsModuleTarget(rhs, luauCtx);
        if (del) luauCtx.delegateTargets.push({ ...del, line: nodeLine(stmtNode) });
    }
    const instPath = evalInstancePath(rhs, luauCtx.instancePaths, luauCtx.isBarrelTarget);
    if (instPath) {
        luauCtx.instancePaths.set(lhsChain.join("."), instPath);
        const instSpec = instancePathToSpec(instPath);
        if (instSpec && (isPrim || isBarrel)) luauCtx.instanceExports[key] = instSpec;
    }
    const modTarget = resolveLuauRhsModuleTarget(rhs, luauCtx);
    if (modTarget) {
        if (isPrim) {
            luauCtx.submodules[key] = modTarget;
            const unwRhs = unwrapExpr(rhs);
            if (
                !isInsideNestedFunction(stmtNode) &&
                unwRhs?.type === "identifier" &&
                luauCtx.reqBindings.has(unwRhs.text)
            )
                luauCtx.reexportIdentStarts.add(unwRhs.startIndex);
        }
        if (isBarrel) luauCtx.barrelExports[key] = modTarget;
        return;
    }
    const tblNode = unwrapTableConstructor(rhs);
    if (tblNode && (isPrim || isBarrel)) {
        recordLuauTableFields(tblNode, subChain, isBarrel, isPrim, lhsChain[0], luauCtx);
        if (isPrim && !isInsideNestedFunction(stmtNode) && lhsChain.length === 2)
            appendExportedLuauValue(luauCtx, key, rhs, stmtNode, lhs);
        return;
    }
    if (isPrim && !isInsideNestedFunction(stmtNode) && lhsChain.length === 2) {
        appendExportedLuauValue(luauCtx, key, rhs, stmtNode, lhs);
        return;
    }
    const unwRhs = unwrapExpr(rhs);
    if (isPrim && unwRhs?.type === "identifier" && !key.startsWith("__"))
        exportLuauLocalAlias(luauCtx, key, unwRhs.text, stmtNode);
}

function isChunkReturnedFn(n) {
    if (n?.type !== "function_definition") return false;
    let cur = n.parent;
    while (cur && (cur.type === "parenthesized_expression" || cur.type === "cast_expression")) cur = cur.parent;
    return (
        cur?.type === "expression_list" &&
        cur.parent?.type === "return_statement" &&
        cur.parent.parent?.type === "chunk" &&
        unwrapExpr(cur.namedChild(0))?.id === n.id
    );
}

function extendLuauParamScope(fnNode, parentParams, skipFirst = false) {
    const paramsNode =
        fnNode.childForFieldName("parameters") ?? fnNode.namedChildren?.find((c) => c.type === "parameters");
    const names = extractParamNames(paramsNode);
    const list = skipFirst ? names.slice(1) : names;
    if (!list.length) return parentParams;
    const next = new Set(parentParams);
    for (const nm of list) next.add(nm);
    return next;
}

function scanLuauBindings(n, luauCtx, scopeParams = luauCtx.paramNames) {
    let activeParams = scopeParams;
    if (n.type === "function_declaration" || n.type === "function_definition") {
        activeParams = extendLuauParamScope(n, scopeParams);
    } else if (n.type === "function_call") {
        const line = nodeLine(n),
            spec = extractRequireSpec(n, luauCtx.instancePaths, luauCtx.isBarrelTarget);
        if (spec) {
            luauCtx.rawEdges.push({
                source: luauCtx.rel,
                relation: "imports",
                specifier: spec,
                file: luauCtx.rel,
                ...lineMeta(line),
                ...(isLuauAstTypeContext(n, luauCtx.lines) ? { typeOnly: true } : {}),
            });
        } else if (!isInsideRequireCall(n)) {
            const callee = n.childForFieldName("name"),
                mth = callee?.type === "method_index_expression" ? callee.childForFieldName("method")?.text : null;
            if (mth === "WaitForChild" || mth === "FindFirstChild" || mth === "GetService") {
                const instSpec = instancePathToSpec(
                    evalLuauCallPath(n, luauCtx.instancePaths, luauCtx.isBarrelTarget, activeParams),
                );
                if (instSpec) {
                    const enc = enclosingDef(luauCtx.defs, n.startIndex);
                    luauCtx.rawEdges.push({
                        source: enc?.id ?? luauCtx.rel,
                        relation: "instance_ref",
                        specifier: instSpec,
                        file: luauCtx.rel,
                        ...lineMeta(line),
                    });
                }
            }
        }
    } else if (n.type === "assignment_statement") {
        const vars = n.namedChild(0),
            exprs = n.namedChild(1);
        if (vars?.type === "variable_list" && exprs?.type === "expression_list") {
            const lhsVars = extractLuauAssignmentVars(vars);
            for (let i = 0; i < Math.min(lhsVars.length, exprs.namedChildCount); i++) {
                const lhs = lhsVars[i].node,
                    rhs = exprs.namedChild(i);
                if (!lhs || !rhs) continue;
                if (lhs.type === "identifier") scanLuauIdentAssignment(lhs, rhs, n, luauCtx);
                else scanLuauMemberAssignment(lhs, rhs, n, luauCtx);
            }
        }
    } else if (n.type === "return_statement" && n.parent?.type === "chunk") {
        const val = unwrapExpr(n.namedChild(0)?.namedChild(0));
        const retTbl =
            unwrapTableConstructor(val) ??
            (val?.type === "function_call"
                ? unwrapTableConstructor(val.childForFieldName("arguments")?.namedChild(0))
                : null);
        if (val?.type === "function_definition") {
            if (appendLuauDef(luauCtx, luauCtx.stem, "function", val, true))
                luauCtx.fileNode.returnedSymbol = luauCtx.stem;
        } else if (retTbl) recordLuauTableFields(retTbl, [], luauCtx.isRootInit, true, null, luauCtx);
    }
    for (let i = 0; i < n.namedChildCount; i++) scanLuauBindings(n.namedChild(i), luauCtx, activeParams);
}

function findLuauDelegateTarget(n, luauCtx) {
    const directReq = (val) => {
        const b = val?.type === "identifier" ? luauCtx.reqBindings.get(val.text) : null;
        return b?.spec && !b.chain?.length ? { spec: b.spec, chain: [], line: nodeLine(n) } : null;
    };
    let found = null;
    const isTopLevel = n.parent?.type === "chunk";
    const isTopReturn = n.type === "return_statement" && isTopLevel;
    const inNestedFn = isInsideNestedFunction(n);
    if (isTopReturn) {
        const retVal = unwrapExpr(n.namedChild(0)?.namedChild(0));
        found = directReq(retVal);
        if (
            !found &&
            retVal?.type === "function_call" &&
            unwrapExpr(retVal.childForFieldName("name"))?.text === "setmetatable"
        ) {
            const a1 = unwrapExpr(retVal.childForFieldName("arguments")?.namedChild(1));
            found =
                directReq(a1) ??
                (() => {
                    const t = resolveLuauRhsModuleTarget(a1, luauCtx);
                    return t ? { ...t, line: nodeLine(n) } : null;
                })();
        }
    } else if (!inNestedFn && n.type === "field" && n.childForFieldName("name")?.text === "__index") {
        const t = resolveLuauRhsModuleTarget(n.childForFieldName("value"), luauCtx);
        if (t) found = { ...t, line: nodeLine(n) };
    } else if (
        !inNestedFn &&
        n.type === "function_call" &&
        unwrapExpr(n.childForFieldName("name"))?.text === "setmetatable"
    ) {
        const a1 = unwrapExpr(n.childForFieldName("arguments")?.namedChild(1));
        found =
            directReq(a1) ??
            (() => {
                const t = resolveLuauRhsModuleTarget(a1, luauCtx);
                return t ? { ...t, line: nodeLine(n) } : null;
            })();
    }
    if (!inNestedFn) {
        for (let i = 0; i < n.namedChildCount; i++) {
            const ch = findLuauDelegateTarget(n.namedChild(i), luauCtx);
            if (ch) found = ch;
        }
    }
    return (
        found ?? (luauCtx.delegateTargets.length ? luauCtx.delegateTargets[luauCtx.delegateTargets.length - 1] : null)
    );
}

function scanLuauReexports(n, luauCtx) {
    if (n.type === "field" && !isInsideNestedFunction(n)) {
        const fname = n.childForFieldName("name"),
            fval = unwrapExpr(n.childForFieldName("value"));
        const tblCtx = enclosingTableContext(n, luauCtx.isPrimaryTable);
        if (!tblCtx || tblCtx.exported) {
            if (fname?.type === "identifier" && fval?.type === "dot_index_expression") {
                const chain = extractAccessChain(fval);
                const b = chain?.length === 2 ? luauCtx.reqBindings.get(chain[0]) : null;
                if (b?.spec && !b.chain?.length) {
                    const baseIdent = unwrapExpr(fval.childForFieldName("table"));
                    if (baseIdent?.type === "identifier") luauCtx.reexportIdentStarts.add(baseIdent.startIndex);
                    luauCtx.defNameAt.add(fname.startIndex);
                    const d = appendLuauDef(
                        luauCtx,
                        tblCtx?.prefix ? `${tblCtx.prefix}.${fname.text}` : fname.text,
                        "function",
                        n,
                        true,
                    );
                    if (d) {
                        luauCtx.rawEdges.push({
                            source: d.id,
                            relation: "calls",
                            file: luauCtx.rel,
                            specifier: b.spec,
                            chain: [chain[1]],
                            name: chain[1],
                            ...lineMeta(nodeLine(n)),
                        });
                        luauCtx.rawValueRefs.push({
                            at: fval.startIndex,
                            line: nodeLine(n),
                            name: chain[1],
                            specifier: b.spec,
                            chain: [chain[1]],
                            valueRef: true,
                        });
                    }
                }
            } else if (fname?.type === "identifier" && fval?.type === "identifier") {
                const b = luauCtx.reqBindings.get(fval.text);
                if (b?.spec && !b.chain?.length) {
                    luauCtx.reexportIdentStarts.add(fval.startIndex);
                    luauCtx.rawEdges.push({
                        source: luauCtx.rel,
                        relation: "reexports",
                        specifier: b.spec,
                        exportedName: tblCtx?.prefix ? `${tblCtx.prefix}.${fname.text}` : fname.text,
                        star: true,
                        file: luauCtx.rel,
                        ...lineMeta(nodeLine(n)),
                    });
                }
            }
        }
    }
    for (let i = 0; i < n.namedChildCount; i++) scanLuauReexports(n.namedChild(i), luauCtx);
}

function pushCall(luauCtx, node, call) {
    call.at = node.startIndex;
    call.line = nodeLine(node);
    luauCtx.rawCalls.push(call);
}

function resolveLexicalSameFileFn(luauCtx, name, pos) {
    let best = null,
        bestLen = Infinity;
    for (const d of luauCtx.defs) {
        if ((d.kind !== "function" && d.kind !== "method") || d.name !== name || d.isMemberDef) continue;
        if (pos < d.scopeStart || pos > d.scopeEnd) continue;
        const len = d.scopeEnd - d.scopeStart;
        if (len < bestLen || (len === bestLen && d.startIndex <= pos && (!best || d.startIndex > best.startIndex))) {
            best = d;
            bestLen = len;
        }
    }
    return best;
}

const isShadowedByLocal = (scopeLocals, name, pos) => {
    const end = scopeLocals?.get(name);
    return end !== undefined && pos >= end;
};

/** `extra` is what the call site knows besides the name. */
function recordLuauNameCall(luauCtx, name, node, extra, scopeTypes = null, scopeParams = null, scopeLocals = null) {
    if (luauCtx.defNameAt.has(node.startIndex)) return;
    const scoped = scopeTypes?.get(name);
    if (scoped && !scoped.isUntypedOrPrimitive && (scoped.spec || scoped.barrel)) {
        pushCall(luauCtx, node, {
            name: scoped.chain?.length ? scoped.chain[scoped.chain.length - 1] : name,
            specifier: scoped.spec,
            barrel: scoped.barrel,
            chain: scoped.chain ?? [],
            directModuleCall: !scoped.chain?.length,
            ...extra,
        });
        return;
    }
    const shadowed = Boolean(scopeParams?.has(name) || isShadowedByLocal(scopeLocals, name, node.startIndex));
    if (shadowed) return;
    const localFn = resolveLexicalSameFileFn(luauCtx, name, node.startIndex);
    if (localFn?.inNestedFn) {
        pushCall(luauCtx, node, { name, targetId: localFn.id, sameFileOnly: true, ...extra });
        return;
    }
    const b = luauCtx.reqBindings.get(name);
    if (b) {
        pushCall(luauCtx, node, {
            name: b.chain?.length ? b.chain[b.chain.length - 1] : name,
            specifier: b.spec,
            barrel: b.barrel,
            chain: b.chain ?? [],
            directModuleCall: !b.chain?.length,
            ...extra,
        });
        return;
    }
    if (localFn) {
        pushCall(luauCtx, node, { name, targetId: localFn.id, sameFileOnly: true, ...extra });
        return;
    }
    if (!LUAU_GLOBAL_BUILTINS.has(name) && !luauCtx.sameFileFnNames.has(name))
        pushCall(luauCtx, node, { name, ...extra });
}

/** Roblox RemoteEvent/RemoteFunction emit or listen. */
function recordLuauRemoteEvent(luauCtx, chain, node) {
    const leaf = chain[chain.length - 1];
    const isListen =
        (leaf === "Connect" || leaf === "Once") &&
        chain.length >= 3 &&
        REMOTE_SIGNAL_PROPS.has(chain[chain.length - 2]);
    if (!isListen && !REMOTE_EMIT_METHODS.has(leaf)) return;
    const channel = resolveRemoteChannelName(chain.slice(0, isListen ? -2 : -1), luauCtx);
    if (channel)
        luauCtx.rawEdges.push({
            source: enclosingDef(luauCtx.defs, node.startIndex)?.id ?? luauCtx.rel,
            relation: isListen ? "roblox_remote_listen" : "roblox_remote_emit",
            channel,
            file: luauCtx.rel,
            ...lineMeta(nodeLine(node)),
        });
}

const moduleMember = (mod, members) => ({
    name: members[members.length - 1],
    specifier: mod.spec,
    barrel: mod.barrel,
    chain: [...(mod.chain ?? []), ...members],
});

/** The call of a member on a value of a known type: a class in this file or something of another module. */
function typedMemberCall(type, members) {
    if (type.sameFileClass) {
        const name = members.join(".");
        return { name: `${type.sameFileClass}.${name}`, fallbackName: name, sameFileOnly: true, noFallback: true };
    }
    if (!type.spec && !type.barrel && !type.callReturnOf) return null;
    const call = moduleMember(type, members);
    if (type.callReturnOf) call.callReturnOf = type.callReturnOf;
    if (type.chainedVia) call.chainedVia = type.chainedVia;
    return call;
}

const isLuauStdlibHead = (head) => LUAU_STDLIB_TABLES.has(head) || head === "vector";

/** What `head.members()` calls, by what the head is. */
function luauMemberCall(
    luauCtx,
    chain,
    scopeTypes,
    scopeParams,
    scopeLocals,
    scopePlainTables,
    pos,
    isColon = false,
    scopeInnerParams = null,
) {
    const head = chain[0],
        leaf = chain[chain.length - 1],
        members = chain.slice(1);
    const type = scopeTypes.get(head);
    if (type?.isUntypedOrPrimitive)
        return { name: leaf, recvName: head, chain: members, sameFileOnly: true, noFallback: true, isColon };
    const typed = type && typedMemberCall(type, members);
    if (typed) return typed;
    const isLocalShadow = isShadowedByLocal(scopeLocals, head, pos);
    const isNestedFnShadow = Boolean(resolveLexicalSameFileFn(luauCtx, head, pos)?.inNestedFn);
    const isParam = Boolean(scopeParams?.has(head));
    const isInnerParam = Boolean(scopeInnerParams?.has(head));
    if (
        !isLocalShadow &&
        !isNestedFnShadow &&
        !isInnerParam &&
        (!isParam || luauCtx.paramNames.has(head)) &&
        luauCtx.isBarrelTarget(head)
    ) {
        return { name: leaf, barrel: true, chain: members, isColon };
    }
    const isShadowed = isParam || isLocalShadow || isNestedFnShadow;
    if (!isShadowed) {
        const binding = luauCtx.reqBindings.get(head);
        if (binding) return moduleMember(binding, members);
        const isPrimary = luauCtx.isPrimaryTable(head);
        const sub = isPrimary ? luauCtx.submodules[members[0]] : null;
        if (sub) {
            const subChain = [...(sub.chain ?? []), ...chain.slice(2)];
            return {
                name: leaf,
                specifier: sub.spec,
                barrel: sub.barrel,
                chain: subChain,
                directModuleCall: subChain.length === 0,
            };
        }
        if (head === "self") {
            const hasDelegate = Boolean(luauCtx.fileNode.delegateSpec || luauCtx.fileNode.delegateTarget);
            return {
                name: members.join("."),
                fallbackName: leaf,
                sameFileOnly: true,
                isColon,
                ...(hasDelegate ? {} : { noFallback: true }),
            };
        }
        if (isPrimary)
            return { name: members.join("."), fallbackName: leaf, sameFileOnly: true, noFallback: true, isColon };
        if (luauCtx.localTables.has(head))
            return { name: chain.join("."), fallbackName: leaf, sameFileOnly: true, noFallback: true, isColon };
    }
    if (isParam) {
        return {
            name: leaf,
            recvName: head,
            chain: members,
            sameFileOnly: true,
            isColon,
            ...(luauCtx.reqBindings.has(head) ? { noFallback: true } : {}),
        };
    }
    if (isLocalShadow || isNestedFnShadow) {
        const noFallback = Boolean(scopePlainTables?.has(head) || luauCtx.reqBindings.has(head) || isNestedFnShadow);
        return {
            name: leaf,
            recvName: head,
            chain: members,
            sameFileOnly: true,
            isColon,
            isShadowedLocal: true,
            ...(noFallback ? { noFallback: true } : {}),
        };
    }
    if (scopePlainTables?.has(head))
        return { name: chain.join("."), fallbackName: leaf, sameFileOnly: true, noFallback: true, isColon };
    return { name: leaf, recvName: head, chain: members, sameFileOnly: true, isColon };
}

function recordLuauChainCall(
    luauCtx,
    chain,
    node,
    scopeTypes,
    scopeParams,
    scopeLocals,
    scopePlainTables = null,
    isColon = false,
    scopeInnerParams = null,
) {
    if (chain.length === 1)
        return recordLuauNameCall(luauCtx, chain[0], node, null, scopeTypes, scopeParams, scopeLocals);
    // Before the check for the standard library, so that game, script and workspace work.
    recordLuauRemoteEvent(luauCtx, chain, node);
    if (!isLuauStdlibHead(chain[0]))
        pushCall(
            luauCtx,
            node,
            luauMemberCall(
                luauCtx,
                chain,
                scopeTypes,
                scopeParams,
                scopeLocals,
                scopePlainTables,
                node.startIndex,
                isColon,
                scopeInnerParams,
            ),
        );
}

function inspectLuauReceiverExprCall(callee, luauCtx, scopeTypes) {
    if (callee.type !== "dot_index_expression" && callee.type !== "method_index_expression") return false;
    const recvNode = callee.childForFieldName("table"),
        fld = callee.childForFieldName("field") ?? callee.childForFieldName("method");
    const type = recvNode && fld ? inferExprModuleTarget(recvNode, luauCtx, scopeTypes) : null;
    const call = type && !type.isUntypedOrPrimitive ? typedMemberCall(type, [fld.text]) : null;
    if (call) pushCall(luauCtx, fld, call);
    return Boolean(call);
}

function inspectLuauCallArgs(
    args,
    chain,
    luauCtx,
    scopeTypes,
    scopeParams,
    scopeLocals,
    scopePlainTables,
    scopeInnerParams = null,
) {
    if (!args) return;
    const isHO =
        chain && (HIGHER_ORDER_CALL_KEYS.has(chain.join(".")) || HIGHER_ORDER_CALL_LEAVES.has(chain[chain.length - 1]));
    for (let i = 0; i < args.namedChildCount; i++) {
        const arg = unwrapExpr(args.namedChild(i));
        if (!arg) continue;
        if (arg.type === "identifier" && (luauCtx.sameFileFnNames.has(arg.text) || luauCtx.reqBindings.has(arg.text))) {
            recordLuauNameCall(
                luauCtx,
                arg.text,
                arg,
                { sameFileOnly: !luauCtx.reqBindings.has(arg.text), fromCallArg: true },
                scopeTypes,
                scopeParams,
                scopeLocals,
            );
        } else if (isHO && arg.type === "dot_index_expression") {
            const ac = extractAccessChain(arg);
            if (ac)
                recordLuauChainCall(
                    luauCtx,
                    ac,
                    arg,
                    scopeTypes,
                    scopeParams,
                    scopeLocals,
                    scopePlainTables,
                    false,
                    scopeInnerParams,
                );
        }
    }
}

function inspectLuauDirectRequireCallee(callee, luauCtx) {
    if (callee.type === "function_call") {
        const reqSpec = extractRequireSpec(callee, luauCtx.instancePaths, luauCtx.isBarrelTarget);
        if (reqSpec)
            luauCtx.rawCalls.push({
                at: callee.startIndex,
                line: nodeLine(callee),
                name: luauCtx.stem,
                specifier: reqSpec,
                chain: [],
                directModuleCall: true,
            });
    } else if (callee.type === "dot_index_expression" || callee.type === "method_index_expression") {
        const fld = callee.childForFieldName("field") ?? callee.childForFieldName("method");
        const reqSpec = fld
            ? extractRequireSpec(callee.childForFieldName("table"), luauCtx.instancePaths, luauCtx.isBarrelTarget)
            : null;
        if (reqSpec)
            luauCtx.rawCalls.push({
                at: fld.startIndex,
                line: nodeLine(fld),
                name: fld.text,
                specifier: reqSpec,
                chain: [fld.text],
            });
    }
}

function inspectLuauFunctionCall(
    n,
    luauCtx,
    scopeTypes,
    scopeParams,
    scopeLocals,
    scopePlainTables,
    scopeInnerParams = null,
) {
    const callee = unwrapExpr(n.childForFieldName("name")),
        args = n.childForFieldName("arguments");
    if (!callee) return;
    const isColon = callee.type === "method_index_expression";
    if (isColon && callee.childForFieldName("method")?.text === "GetChildren") {
        const dirSpec = instancePathToSpec(
            evalInstancePath(
                callee.childForFieldName("table"),
                luauCtx.instancePaths,
                luauCtx.isBarrelTarget,
                scopeParams,
            ),
        );
        if (dirSpec) {
            const enc = enclosingDef(luauCtx.defs, n.startIndex);
            luauCtx.rawEdges.push({
                source: luauCtx.rel,
                callerId: enc?.id ?? luauCtx.rel,
                relation: "imports_children",
                specifier: dirSpec,
                file: luauCtx.rel,
                ...lineMeta(nodeLine(n)),
            });
        }
    }
    inspectLuauDirectRequireCallee(callee, luauCtx);
    const chain = extractAccessChain(callee);
    const tblType =
        callee.type === "dot_index_expression" || callee.type === "method_index_expression"
            ? callee.childForFieldName("table")?.type
            : null;
    const tok = callee.childForFieldName?.("field") ?? callee.childForFieldName?.("method") ?? callee;
    if (!chain || tblType === "parenthesized_expression" || tblType === "cast_expression") {
        if (!inspectLuauReceiverExprCall(callee, luauCtx, scopeTypes) && chain)
            recordLuauChainCall(
                luauCtx,
                chain,
                tok,
                scopeTypes,
                scopeParams,
                scopeLocals,
                scopePlainTables,
                isColon,
                scopeInnerParams,
            );
    } else {
        const last = chain[chain.length - 1];
        recordLuauChainCall(
            luauCtx,
            chain,
            tok,
            scopeTypes,
            scopeParams,
            scopeLocals,
            scopePlainTables,
            isColon,
            scopeInnerParams,
        );
        if ((last === "new" || last === "create") && chain.length >= 2 && !isLuauStdlibHead(chain[0]) && args) {
            const cls = extractStringLiteral(args);
            if (cls && /^[A-Z][A-Za-z0-9_]*$/.test(cls)) pushCall(luauCtx, tok, { name: last, factoryClass: cls });
        }
    }
    inspectLuauCallArgs(args, chain, luauCtx, scopeTypes, scopeParams, scopeLocals, scopePlainTables, scopeInnerParams);
}

function extendLuauTypeParams(node, parentTypeParams) {
    if (node.type !== "type_definition") return parentTypeParams;
    const nameNode = node.childForFieldName("name") ?? node.namedChild(0);
    if (nameNode?.type !== "generic_type" || nameNode.namedChildCount < 2) return parentTypeParams;
    const next = new Set(parentTypeParams);
    for (let i = 1; i < nameNode.namedChildCount; i++) {
        const tp = nameNode.namedChild(i);
        if (tp?.type === "identifier" && tp.text) next.add(tp.text);
    }
    return next;
}

function isBareLuauTypeIdentifier(n, p, typeParams) {
    if (!p) return false;
    if (typeParams?.has(n.text)) return false;
    const pt = p.type;
    if (pt === "variable_list") return n.previousSibling?.type === ":";
    if (pt === "object_type" || pt === "function_type") {
        // Object field keys and named function-type params precede `:` (value/param types follow `:`).
        if (n.nextSibling?.type === ":" && n.previousSibling?.type !== ":") return false;
        return true;
    }
    if (pt === "object_field_type") {
        const keyNode = p.childForFieldName?.("key") ?? p.namedChild(0);
        if (keyNode?.id === n.id && n.nextSibling?.type === ":") return false;
        return true;
    }
    if (LUAU_TYPE_PARENT_TYPES.has(pt)) return true;
    if (pt === "type_definition") return p.childForFieldName("name")?.id !== n.id;
    if (pt === "function_declaration" || pt === "function_definition")
        return n.previousSibling?.type === ":" && p.childForFieldName("name")?.id !== n.id;
    if (pt === "parameter") return n.previousSibling?.type === ":" || p.namedChild(1)?.id === n.id;
    if (pt === "cast_expression") return n.previousSibling?.type === "::" || p.namedChild(1)?.id === n.id;
    return (
        pt === "generic_type" &&
        !(p.parent?.type === "type_definition" && p.parent.childForFieldName("name")?.id === p.id)
    );
}

function recordLocalShadowNames(stmtNode, scopeLocals, scopePlainTables) {
    if (stmtNode.parent?.type !== "variable_declaration" || !isInsideNestedFunction(stmtNode)) return;
    const vars = stmtNode.namedChild(0),
        exprs = stmtNode.namedChild(1);
    if (vars?.type !== "variable_list") return;
    const entries = extractLuauAssignmentVars(vars);
    for (let i = 0; i < entries.length; i++) {
        const lhs = entries[i].node;
        const rhs = exprs?.type === "expression_list" ? exprs.namedChild(i) : null;
        if (lhs?.type === "identifier" && !unwrapFunctionDef(rhs)) {
            scopeLocals.set(lhs.text, stmtNode.endIndex);
            if (unwrapTableConstructor(rhs)) scopePlainTables?.add(lhs.text);
            else scopePlainTables?.delete(lhs.text);
        }
    }
}

/** Walks up through enclosing `(expr)` and `expr :: Type` wrappers around an expression node. */
function unwrapEnclosingExpr(node) {
    let cur = node,
        parent = node.parent;
    while (parent?.type === "parenthesized_expression" || parent?.type === "cast_expression") {
        if (parent.type === "cast_expression" && parent.namedChild(0)?.id !== cur.id) break;
        cur = parent;
        parent = cur.parent;
    }
    return { expr: cur, parent };
}

function inspectLuauDotIndex(n, luauCtx) {
    const fld = n.childForFieldName("field"),
        tbl = n.childForFieldName("table");
    const directSpec =
        fld?.type === "identifier" && tbl?.type === "function_call"
            ? extractRequireSpec(tbl, luauCtx.instancePaths, luauCtx.isBarrelTarget)
            : null;
    if (!directSpec) return;
    const { expr, parent } = unwrapEnclosingExpr(n);
    const isMethodTable =
        parent?.type === "method_index_expression" && parent.childForFieldName("table")?.id === expr.id;
    const isCallee = parent?.type === "function_call" && unwrapExpr(parent.childForFieldName("name"))?.id === n.id;
    if (isMethodTable || isCallee) return;
    luauCtx.rawValueRefs.push({
        at: fld.startIndex,
        line: nodeLine(fld),
        name: fld.text,
        specifier: directSpec,
        chain: [fld.text],
        valueRef: true,
    });
}

function inspectLuauFieldType(n, luauCtx) {
    const mod = n.namedChild(0),
        tn = n.namedChild(1);
    if (mod?.type !== "identifier" || tn?.type !== "identifier" || luauCtx.defNameAt.has(tn.startIndex)) return;
    const b = luauCtx.reqBindings.get(mod.text),
        line = nodeLine(tn);
    if (b) {
        luauCtx.typeUsedReqVars.add(mod.text);
        luauCtx.rawRefs.push({
            at: tn.startIndex,
            line,
            name: tn.text,
            specifier: b.spec,
            barrel: b.barrel,
            chain: [...(b.chain ?? []), tn.text],
        });
    } else if (luauCtx.isBarrelTarget(mod.text)) {
        luauCtx.rawRefs.push({ at: tn.startIndex, line, name: tn.text, barrel: true, chain: [tn.text] });
    }
}

function isLuauKeyPosition(n, p) {
    if (
        (p?.type === "dot_index_expression" || p?.type === "method_index_expression") &&
        p.childForFieldName("table")?.id !== n.id
    )
        return true;
    if (p?.type === "field" && p.childForFieldName("name")?.id === n.id) return true;
    return (p?.type === "variable_list" || p?.type === "parameter") && n.previousSibling?.type !== ":";
}

function recordLuauReqValueRef(n, _p, reqBound, luauCtx) {
    if ((!reqBound.spec && !reqBound.barrel) || isInsideRequireCall(n)) return;
    const { expr: refNode, parent: refParent } = unwrapEnclosingExpr(n);
    const isDotTable =
        refParent?.type === "dot_index_expression" && refParent.childForFieldName("table")?.id === refNode.id;
    const isMethodTable =
        refParent?.type === "method_index_expression" && refParent.childForFieldName("table")?.id === refNode.id;
    const isDirectCallee =
        refParent?.type === "function_call" && unwrapExpr(refParent.childForFieldName("name"))?.id === n.id;
    const isWrappedCast = refNode.id !== n.id;
    if (!reqBound.chain?.length) {
        if (!isWrappedCast || (!isDotTable && !isMethodTable && !isDirectCallee)) {
            luauCtx.rawValueRefs.push({
                at: n.startIndex,
                line: nodeLine(n),
                specifier: reqBound.spec,
                barrel: reqBound.barrel,
                targetReturnedValue: true,
                ...(!isDotTable && !isMethodTable && !isDirectCallee && refParent?.type !== "arguments"
                    ? { allowFnRef: true }
                    : {}),
            });
        }
    } else if (!isDotTable && !isMethodTable && !isDirectCallee) {
        luauCtx.rawValueRefs.push({
            at: n.startIndex,
            line: nodeLine(n),
            name: reqBound.chain[reqBound.chain.length - 1],
            specifier: reqBound.spec,
            barrel: reqBound.barrel,
            chain: [...reqBound.chain],
            valueRef: true,
        });
    }
    if (!isDotTable) return;
    let top = refParent;
    const tail = [];
    for (;;) {
        const fld = top.childForFieldName("field");
        if (fld?.type !== "identifier") return;
        tail.push(fld);
        if (top.parent?.type === "dot_index_expression" && top.parent.childForFieldName("table")?.id === top.id) {
            top = top.parent;
            continue;
        }
        break;
    }
    const fld = tail[0],
        leaf = tail[tail.length - 1];
    const { expr: topExpr, parent: topParent } = unwrapEnclosingExpr(top);
    const isTopMethodTable =
        topParent?.type === "method_index_expression" && topParent.childForFieldName("table")?.id === topExpr.id;
    const isTopCallee =
        topParent?.type === "function_call" && unwrapExpr(topParent.childForFieldName("name"))?.id === top.id;
    if (tail.length > 1) {
        luauCtx.rawValueRefs.push({
            at: fld.startIndex,
            line: nodeLine(fld),
            name: fld.text,
            specifier: reqBound.spec,
            barrel: reqBound.barrel,
            chain: [...(reqBound.chain ?? []), fld.text],
            valueRef: true,
        });
    }
    if (isTopMethodTable || isTopCallee) return;
    luauCtx.rawValueRefs.push({
        at: leaf.startIndex,
        line: nodeLine(leaf),
        name: leaf.text,
        specifier: reqBound.spec,
        barrel: reqBound.barrel,
        chain: [...(reqBound.chain ?? []), ...tail.map((f) => f.text)],
        valueRef: true,
        ...(topParent?.type !== "arguments" ? { allowFnRef: true } : {}),
    });
}

function inspectLuauIdentifier(n, luauCtx, activeParams, activeTypeParams, activeLocals) {
    if (luauCtx.defNameAt.has(n.startIndex)) return;
    const p = n.parent;
    const isKey = isLuauKeyPosition(n, p);
    const isShadowed = activeParams.has(n.text) || isShadowedByLocal(activeLocals, n.text, n.startIndex);
    const nestedLocalFn = !isKey && !isShadowed ? resolveLexicalSameFileFn(luauCtx, n.text, n.startIndex) : null;
    const reqBound = !isKey && !isShadowed && !nestedLocalFn?.inNestedFn ? luauCtx.reqBindings.get(n.text) : undefined;
    const isTypeUse = p?.type === "field_type" || isLuauAstTypeContext(n, luauCtx.lines);
    if (reqBound && n.startIndex !== reqBound.declStartIndex) {
        (isTypeUse ? luauCtx.typeUsedReqVars : luauCtx.runtimeUsedReqVars).add(n.text);
        if (!isTypeUse && !luauCtx.reexportIdentStarts.has(n.startIndex))
            recordLuauReqValueRef(n, p, reqBound, luauCtx);
    } else if (
        !isKey &&
        !isShadowed &&
        !isTypeUse &&
        !LUAU_GLOBAL_BUILTINS.has(n.text) &&
        !(p?.type === "function_call" && unwrapExpr(p.childForFieldName("name"))?.id === n.id) &&
        !(p?.type === "expression_list" && p.parent?.type === "return_statement" && p.parent.parent?.type === "chunk")
    ) {
        if (nestedLocalFn) {
            luauCtx.rawCalls.push({
                at: n.startIndex,
                line: nodeLine(n),
                name: n.text,
                targetId: nestedLocalFn.id,
                sameFileOnly: true,
            });
        }
    }
    if (!isBareLuauTypeIdentifier(n, p, activeTypeParams)) return;
    const b = luauCtx.reqBindings.get(n.text),
        line = nodeLine(n);
    luauCtx.rawRefs.push(
        b?.chain?.length
            ? {
                  at: n.startIndex,
                  line,
                  name: b.chain[b.chain.length - 1],
                  specifier: b.spec,
                  barrel: b.barrel,
                  chain: b.chain,
              }
            : { at: n.startIndex, line, name: n.text },
    );
}

function scanLuauCallsAndTypes(
    n,
    luauCtx,
    scopeTypes,
    scopeParams = luauCtx.paramNames,
    typeParams = null,
    scopeLocals = new Map(),
    scopePlainTables = new Set(),
    scopeInnerParams = new Set(),
) {
    let activeScope = scopeTypes,
        activeParams = scopeParams,
        activeTypeParams = typeParams,
        activeLocals = scopeLocals,
        activePlainTables = scopePlainTables,
        activeInnerParams = scopeInnerParams;
    if (n.type === "type_definition") activeTypeParams = extendLuauTypeParams(n, typeParams);
    else if (n.type === "block") {
        activeLocals = new Map(scopeLocals);
        activePlainTables = new Set(scopePlainTables);
    } else if (n.type === "for_statement") {
        activeScope = new Map(scopeTypes);
        activeLocals = new Map(scopeLocals);
        activePlainTables = new Set(scopePlainTables);
        const clause = n.childForFieldName("clause") ?? n.namedChild(0);
        if (clause?.type === "for_generic_clause") {
            const vars = clause.namedChild(0);
            if (vars?.type === "variable_list") {
                for (const entry of extractLuauAssignmentVars(vars)) {
                    if (entry.node?.type === "identifier") {
                        activeLocals.set(entry.node.text, clause.endIndex);
                        activeScope.delete(entry.node.text);
                        activePlainTables.delete(entry.node.text);
                    }
                }
            }
        } else if (clause?.type === "for_numeric_clause") {
            const nm = clause.childForFieldName("name") ?? clause.namedChild(0);
            if (nm?.type === "identifier") {
                activeLocals.set(nm.text, clause.endIndex);
                activeScope.delete(nm.text);
                activePlainTables.delete(nm.text);
            }
        }
    } else if (n.type === "function_declaration" || n.type === "function_definition") {
        activeScope = pushFunctionScopeTypes(n, luauCtx, scopeTypes);
        activeParams = extendLuauParamScope(n, scopeParams);
        activeInnerParams = extendLuauParamScope(n, scopeInnerParams, isChunkReturnedFn(n));
        activeLocals = new Map(scopeLocals);
        activePlainTables = new Set(scopePlainTables);
    } else if (n.type === "assignment_statement") {
        recordAssignmentScopeTypes(n, luauCtx, activeScope);
        recordLocalShadowNames(n, activeLocals, activePlainTables);
    } else if (n.type === "dot_index_expression") inspectLuauDotIndex(n, luauCtx);
    else if (n.type === "function_call")
        inspectLuauFunctionCall(
            n,
            luauCtx,
            activeScope,
            activeParams,
            activeLocals,
            activePlainTables,
            activeInnerParams,
        );
    else if (n.type === "field_type") inspectLuauFieldType(n, luauCtx);
    else if (n.type === "identifier") inspectLuauIdentifier(n, luauCtx, activeParams, activeTypeParams, activeLocals);
    for (let i = 0; i < n.namedChildCount; i++)
        scanLuauCallsAndTypes(
            n.namedChild(i),
            luauCtx,
            activeScope,
            activeParams,
            activeTypeParams,
            activeLocals,
            activePlainTables,
            activeInnerParams,
        );
}

function finalizeLuauRawEdges(luauCtx) {
    const { rel, defs, rawCalls, rawRefs, rawEdges, reqBindings, typeUsedReqVars, runtimeUsedReqVars } = luauCtx;
    const typeOnlySpecs = new Set(),
        runtimeSpecs = new Set();
    for (const [v, b] of reqBindings) {
        if (!b.spec) continue;
        if (runtimeUsedReqVars.has(v)) runtimeSpecs.add(b.spec);
        else if (typeUsedReqVars.has(v) && !b.chain?.length) typeOnlySpecs.add(b.spec);
    }
    for (const e of rawEdges)
        if (e.relation === "imports" && e.specifier && typeOnlySpecs.has(e.specifier) && !runtimeSpecs.has(e.specifier))
            e.typeOnly = true;
    for (const c of rawCalls) {
        const { at, line, ...rest } = c;
        rawEdges.push({
            source: enclosingDef(defs, at)?.id ?? rel,
            relation: "calls",
            file: rel,
            ...rest,
            ...lineMeta(line),
        });
    }
    for (const r of rawRefs) {
        const { at, line, ...rest } = r;
        rawEdges.push({
            source: enclosingDef(defs, at)?.id ?? rel,
            relation: "references",
            file: rel,
            ...rest,
            typeOnly: true,
            ...lineMeta(line),
        });
    }
    for (const v of luauCtx.rawValueRefs) {
        const { at, line, ...rest } = v;
        rawEdges.push({
            source: enclosingDef(defs, at)?.id ?? rel,
            relation: "references",
            file: rel,
            ...rest,
            typeOnly: false,
            ...lineMeta(line),
        });
    }
}

export function extractLuau(rel, rawSource, grammar, query, { onTree } = {}) {
    const lines = rawSource.split("\n");
    const nodes = [fileNode(rel, rawSource)],
        [file] = nodes,
        rawEdges = [];
    if (!grammar) return { nodes, rawEdges };
    const masked = maskLuauProtectedSpans(rawSource),
        typeofReqs = extractTypeofRequires(masked.text, masked.saved, masked.re),
        failure = {};
    const root = parsePlain(grammar, normalizeLuauForParse(rawSource, masked), { query, failure });
    if (!root)
        return {
            nodes,
            rawEdges,
            ...(failure.timeoutMs ? { warning: formatParseTimeoutWarning(rel, failure.timeoutMs) } : {}),
        };
    onTree?.(root);
    const luauCtx = buildLuauExtractContext(rel, lines, file, nodes, rawEdges, root);
    extractLuauQueryDefs(luauCtx, root);
    scanLuauExtraDefs(root, luauCtx);
    scanLuauBindings(root, luauCtx);
    collectTypeAliasesAndFnReturns(root, luauCtx);
    for (const tr of typeofReqs) {
        let spec = tr.spec;
        if (!spec && tr.argExpr) {
            const call = parsePlain(grammar, `return require(${tr.argExpr})`)
                ?.namedChild(0)
                ?.namedChild(0)
                ?.namedChild(0);
            spec = call ? extractRequireSpec(call, luauCtx.instancePaths, luauCtx.isBarrelTarget) : null;
        }
        if (!spec) continue;
        rawEdges.push({
            source: rel,
            relation: "imports",
            specifier: spec,
            file: rel,
            ...lineMeta(tr.line),
            ...(tr.typeOnly ? { typeOnly: true } : {}),
        });
        if (tr.field) luauCtx.submodules[tr.field] = { spec, chain: [], ...(tr.typeOnly ? { typeOnly: true } : {}) };
    }
    for (const k of ["submodules", "barrelExports", "instanceExports", "typeExports"])
        if (Object.keys(luauCtx[k]).length) file[k] = luauCtx[k];
    const del = findLuauDelegateTarget(root, luauCtx);
    if (del) {
        if (del.line) file.delegateLine = del.line;
        if (del.spec && !del.chain?.length) file.delegateSpec = del.spec;
        else file.delegateTarget = del;
    }
    scanLuauReexports(root, luauCtx);
    if (luauCtx.returnedTable) {
        const retFn = luauCtx.defs.find(
            (d) => !d.inNestedFn && (d.kind === "function" || d.kind === "method") && d.name === luauCtx.returnedTable,
        );
        if (retFn) {
            retFn.exported = true;
            const node = nodes.find((n) => n.id === retFn.id);
            if (node) node.exported = true;
            file.returnedSymbol = retFn.name;
        }
    }
    const exportedClasses = new Set();
    for (const node of nodes) {
        if (node.exported && node.returnTarget?.sameFileClass) exportedClasses.add(node.returnTarget.sameFileClass);
    }
    if (exportedClasses.size) {
        const exportedClassDefIds = new Set();
        for (const d of luauCtx.defs) {
            if (d.inNestedFn || (d.kind !== "function" && d.kind !== "method")) continue;
            const dot = d.name.indexOf(".");
            if (dot > 0 && exportedClasses.has(d.name.slice(0, dot))) {
                d.exported = true;
                exportedClassDefIds.add(d.id);
            }
        }
        for (let j = 1; j < nodes.length; j++) if (exportedClassDefIds.has(nodes[j].id)) nodes[j].exported = true;
    }
    for (const d of luauCtx.defs) if (d.kind === "function" || d.kind === "method") luauCtx.sameFileFnNames.add(d.name);
    scanLuauCallsAndTypes(root, luauCtx, new Map());
    finalizeLuauRawEdges(luauCtx);
    return { nodes, rawEdges };
}
