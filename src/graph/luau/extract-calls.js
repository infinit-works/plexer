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
]);

const lineMeta = (line) => (line ? { line } : {});

function resolveLuauRhsModuleTarget(rawRhs, luauCtx) {
    const rhs = unwrapExpr(rawRhs);
    if (!rhs) return null;
    if (rhs.type === "binary_expression")
        return (
            resolveLuauRhsModuleTarget(rhs.namedChild(1), luauCtx) ??
            resolveLuauRhsModuleTarget(rhs.namedChild(0), luauCtx)
        );
    if (rhs.type === "if_expression") {
        for (let i = 1; i < rhs.namedChildCount; i++) {
            const hit = resolveLuauRhsModuleTarget(rhs.namedChild(i), luauCtx);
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
        if (b) return { spec: b.spec, barrel: b.barrel, chain: [...(b.chain ?? []), ...chain.slice(1)] };
        if (luauCtx.isBarrelTarget(chain[0])) return { barrel: true, chain: chain.slice(1) };
        if (luauCtx.isPrimaryTable(chain[0]) && luauCtx.submodules[chain[1]]) {
            const sm = luauCtx.submodules[chain[1]];
            return { spec: sm.spec, barrel: sm.barrel, chain: [...(sm.chain ?? []), ...chain.slice(2)] };
        }
        return null;
    }
    if (rhs.type === "function_call") {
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
    for (let i = 0; i < tblNode.namedChildCount; i++) {
        const f = tblNode.namedChild(i);
        if (f?.type !== "field") continue;
        const k = f.childForFieldName("name")?.text,
            v = unwrapExpr(f.childForFieldName("value"));
        if (!k || !v) continue;
        const fullKey = prefixChain.length ? `${prefixChain.join(".")}.${k}` : k;
        if (isPrimaryTarget && v.type === "identifier") exportLuauLocalAlias(luauCtx, fullKey, v.text, f);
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
    const instPath = evalInstancePath(rhs, luauCtx.instancePaths, luauCtx.isBarrelTarget);
    if (instPath) luauCtx.instancePaths.set(lhs.text, instPath);
    const uw = unwrapExpr(rhs);
    if (uw?.type === "function_call") {
        const ch = extractAccessChain(unwrapExpr(uw.childForFieldName("name")));
        const cls =
            ch?.length === 2 && ch[0] === "Instance" && ch[1] === "new"
                ? extractStringLiteral(uw.childForFieldName("arguments"))
                : null;
        if (cls && REMOTE_CLASS_NAMES.has(cls)) luauCtx.remoteVars.set(lhs.text, { remoteClass: cls, name: null });
    }
    const modTarget = resolveLuauRhsModuleTarget(rhs, luauCtx);
    if (modTarget) {
        luauCtx.reqBindings.set(lhs.text, { ...modTarget, declStartIndex: lhs.startIndex });
        if (
            luauCtx.isGetfenvModule &&
            !stmtNode.text.trimStart().startsWith("local ") &&
            !isInsideNestedFunction(stmtNode)
        ) {
            luauCtx.submodules[lhs.text] = modTarget;
        }
    }
    const tblNode = unwrapTableConstructor(rhs);
    if (tblNode) {
        luauCtx.localTables.add(lhs.text);
        recordLuauTableFields(
            tblNode,
            [],
            luauCtx.isBarrelTarget(lhs.text) || luauCtx.isRootInit,
            luauCtx.isPrimaryTable(lhs.text),
            lhs.text,
            luauCtx,
        );
    }
    if (
        lhs.text === luauCtx.returnedTable &&
        !isInsideNestedFunction(stmtNode) &&
        !exprContainsRequire(rhs) &&
        !unwrapFunctionDef(rhs) &&
        !luauCtx.defs.some((d) => !d.inNestedFn && d.name === lhs.text)
    ) {
        const whole = stmtNode.parent?.type === "variable_declaration" ? stmtNode.parent : stmtNode;
        const kind = /^[A-Z][A-Z0-9_]*$/.test(lhs.text) ? "constant" : "variable";
        if (appendLuauDef(luauCtx, lhs.text, kind, whole, true)) {
            luauCtx.defNameAt.add(lhs.startIndex);
            luauCtx.fileNode.returnedValue = lhs.text;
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
        if (isPrim) luauCtx.submodules[key] = modTarget;
        if (isBarrel) luauCtx.barrelExports[key] = modTarget;
        return;
    }
    const tblNode = unwrapTableConstructor(rhs);
    if (tblNode && (isPrim || isBarrel)) {
        recordLuauTableFields(tblNode, subChain, isBarrel, isPrim, lhsChain[0], luauCtx);
        return;
    }
    const unwRhs = unwrapExpr(rhs);
    if (isPrim && unwRhs?.type === "identifier") {
        if (!key.startsWith("__")) exportLuauLocalAlias(luauCtx, key, unwRhs.text, stmtNode);
        return;
    }
    if (
        isPrim &&
        !isInsideNestedFunction(stmtNode) &&
        lhsChain.length === 2 &&
        key !== "__index" &&
        /^[A-Z][A-Z0-9_]{2,}$/.test(key) &&
        !unwrapFunctionDef(rhs) &&
        !luauCtx.defs.some((d) => !d.inNestedFn && d.name === key)
    ) {
        if (appendLuauDef(luauCtx, key, "constant", stmtNode, true)) luauCtx.defNameAt.add(lhs.startIndex);
    }
}

function extendLuauParamScope(fnNode, parentParams) {
    const paramsNode =
        fnNode.childForFieldName("parameters") ?? fnNode.namedChildren?.find((c) => c.type === "parameters");
    const names = extractParamNames(paramsNode);
    if (!names.length) return parentParams;
    const next = new Set(parentParams);
    for (const nm of names) next.add(nm);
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
        if (val?.type === "function_definition") appendLuauDef(luauCtx, luauCtx.stem, "function", val, true);
        else if (retTbl) recordLuauTableFields(retTbl, [], luauCtx.isRootInit, true, null, luauCtx);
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
                    if (d)
                        luauCtx.rawEdges.push({
                            source: d.id,
                            relation: "calls",
                            file: luauCtx.rel,
                            specifier: b.spec,
                            chain: [chain[1]],
                            name: chain[1],
                            ...lineMeta(nodeLine(n)),
                        });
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

/** `extra` is what the call site knows besides the name. */
function recordLuauNameCall(luauCtx, name, node, extra) {
    if (luauCtx.defNameAt.has(node.startIndex)) return;
    const b = luauCtx.reqBindings.get(name);
    if (b)
        pushCall(luauCtx, node, {
            name: b.chain?.length ? b.chain[b.chain.length - 1] : name,
            specifier: b.spec,
            barrel: b.barrel,
            chain: b.chain ?? [],
            directModuleCall: !b.chain?.length,
            ...extra,
        });
    else if (!LUAU_GLOBAL_BUILTINS.has(name)) pushCall(luauCtx, node, { name, ...extra });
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

/** What `head.members()` calls, by what the head is. */
function luauMemberCall(luauCtx, chain, scopeTypes, scopeParams) {
    const head = chain[0],
        leaf = chain[chain.length - 1],
        members = chain.slice(1);
    const type = scopeTypes.get(head);
    if (type?.isUntypedOrPrimitive)
        return { name: leaf, recvName: head, chain: members, sameFileOnly: true, noFallback: true };
    const typed = type && typedMemberCall(type, members);
    if (typed) return typed;
    if (luauCtx.isBarrelTarget(head)) return { name: leaf, barrel: true, chain: members };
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
    if (scopeParams.has(head))
        return { name: leaf, barrel: true, recvName: head, chain: members, fallbackSameFile: true };
    if (head === "self" || isPrimary) return { name: members.join("."), fallbackName: leaf, sameFileOnly: true };
    if (luauCtx.localTables.has(head))
        return { name: chain.join("."), fallbackName: leaf, sameFileOnly: true, noFallback: true };
    return { name: leaf, recvName: head, chain: members, sameFileOnly: true };
}

function recordLuauChainCall(luauCtx, chain, node, scopeTypes, scopeParams) {
    if (chain.length === 1) return recordLuauNameCall(luauCtx, chain[0], node);
    // Before the check for the standard library, so that game, script and workspace work.
    recordLuauRemoteEvent(luauCtx, chain, node);
    if (!LUAU_STDLIB_TABLES.has(chain[0]))
        pushCall(luauCtx, node, luauMemberCall(luauCtx, chain, scopeTypes, scopeParams));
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

function inspectLuauCallArgs(args, chain, luauCtx, scopeTypes, scopeParams) {
    if (!args) return;
    const isHO =
        chain && (HIGHER_ORDER_CALL_KEYS.has(chain.join(".")) || HIGHER_ORDER_CALL_LEAVES.has(chain[chain.length - 1]));
    for (let i = 0; i < args.namedChildCount; i++) {
        const arg = unwrapExpr(args.namedChild(i));
        if (!arg) continue;
        if (arg.type === "identifier" && (luauCtx.sameFileFnNames.has(arg.text) || luauCtx.reqBindings.has(arg.text))) {
            recordLuauNameCall(luauCtx, arg.text, arg, { sameFileOnly: !luauCtx.reqBindings.has(arg.text) });
        } else if (isHO && arg.type === "dot_index_expression") {
            const ac = extractAccessChain(arg);
            if (ac) recordLuauChainCall(luauCtx, ac, arg, scopeTypes, scopeParams);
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

function inspectLuauFunctionCall(n, luauCtx, scopeTypes, scopeParams) {
    const callee = unwrapExpr(n.childForFieldName("name")),
        args = n.childForFieldName("arguments");
    if (!callee) return;
    if (callee.type === "method_index_expression" && callee.childForFieldName("method")?.text === "GetChildren") {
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
            recordLuauChainCall(luauCtx, chain, tok, scopeTypes, scopeParams);
    } else {
        const last = chain[chain.length - 1];
        recordLuauChainCall(luauCtx, chain, tok, scopeTypes, scopeParams);
        if ((last === "new" || last === "create") && chain.length >= 2 && !LUAU_STDLIB_TABLES.has(chain[0]) && args) {
            const cls = extractStringLiteral(args);
            if (cls && /^[A-Z][A-Za-z0-9_]*$/.test(cls)) pushCall(luauCtx, tok, { name: last, factoryClass: cls });
        }
    }
    inspectLuauCallArgs(args, chain, luauCtx, scopeTypes, scopeParams);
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
    if (pt === "object_type") {
        // Object type field keys precede `:` (while field value types follow `:`).
        if (n.nextSibling?.type === ":" && n.previousSibling?.type !== ":") return false;
        return true;
    }
    if (pt === "object_field_type") {
        const keyNode = p.childForFieldName?.("key") ?? p.namedChild(0);
        if (keyNode?.id === n.id && n.nextSibling?.type === ":") return false;
        return true;
    }
    if (LUAU_TYPE_PARENT_TYPES.has(pt)) return true;
    if (pt === "type_definition" || pt === "function_declaration" || pt === "function_definition")
        return p.childForFieldName("name")?.id !== n.id;
    if (pt === "parameter" || pt === "cast_expression") return p.namedChild(1)?.id === n.id;
    return (
        pt === "generic_type" &&
        !(p.parent?.type === "type_definition" && p.parent.childForFieldName("name")?.id === p.id)
    );
}

function scanLuauCallsAndTypes(n, luauCtx, scopeTypes, scopeParams = luauCtx.paramNames, typeParams = null) {
    let activeScope = scopeTypes,
        activeParams = scopeParams,
        activeTypeParams = typeParams;
    if (n.type === "type_definition") activeTypeParams = extendLuauTypeParams(n, typeParams);
    else if (n.type === "function_declaration" || n.type === "function_definition") {
        activeScope = pushFunctionScopeTypes(n, luauCtx, scopeTypes);
        activeParams = extendLuauParamScope(n, scopeParams);
    } else if (n.type === "assignment_statement") recordAssignmentScopeTypes(n, luauCtx, activeScope);
    else if (n.type === "function_call") inspectLuauFunctionCall(n, luauCtx, activeScope, activeParams);
    else if (n.type === "field") {
        const fv = unwrapExpr(n.childForFieldName("value"));
        if (fv?.type === "identifier" && luauCtx.sameFileFnNames.has(fv.text))
            luauCtx.rawCalls.push({ at: fv.startIndex, line: nodeLine(fv), name: fv.text, sameFileOnly: true });
    } else if (n.type === "field_type") {
        const mod = n.namedChild(0),
            tn = n.namedChild(1);
        if (mod?.type === "identifier" && tn?.type === "identifier" && !luauCtx.defNameAt.has(tn.startIndex)) {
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
            } else luauCtx.rawRefs.push({ at: tn.startIndex, line, name: tn.text });
        }
    } else if (n.type === "identifier" && !luauCtx.defNameAt.has(n.startIndex)) {
        const p = n.parent;
        const isKey =
            ((p?.type === "dot_index_expression" || p?.type === "method_index_expression") &&
                p.childForFieldName("table")?.id !== n.id) ||
            (p?.type === "field" && p.childForFieldName("name")?.id === n.id);
        const reqBound = !isKey ? luauCtx.reqBindings.get(n.text) : undefined;
        if (reqBound && n.startIndex !== reqBound.declStartIndex) {
            const isTypeUse = p?.type === "field_type" || isLuauAstTypeContext(n, luauCtx.lines);
            (isTypeUse ? luauCtx.typeUsedReqVars : luauCtx.runtimeUsedReqVars).add(n.text);
            if (!isTypeUse && !luauCtx.reexportIdentStarts.has(n.startIndex)) {
                if (!reqBound.chain?.length && (reqBound.spec || reqBound.barrel)) {
                    luauCtx.rawValueRefs.push({
                        at: n.startIndex,
                        line: nodeLine(n),
                        specifier: reqBound.spec,
                        barrel: reqBound.barrel,
                        targetReturnedValue: true,
                    });
                }
                if (p?.type === "dot_index_expression" && p.childForFieldName("table")?.id === n.id) {
                    const fld = p.childForFieldName("field");
                    if (fld?.type === "identifier" && (reqBound.spec || reqBound.barrel)) {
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
                }
            }
        }
        if (isBareLuauTypeIdentifier(n, p, activeTypeParams)) {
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
    }
    for (let i = 0; i < n.namedChildCount; i++)
        scanLuauCallsAndTypes(n.namedChild(i), luauCtx, activeScope, activeParams, activeTypeParams);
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
    for (const k of ["submodules", "barrelExports", "instanceExports"])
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
    for (const d of luauCtx.defs) if (d.kind === "function" || d.kind === "method") luauCtx.sameFileFnNames.add(d.name);
    scanLuauCallsAndTypes(root, luauCtx, new Map());
    finalizeLuauRawEdges(luauCtx);
    return { nodes, rawEdges };
}
