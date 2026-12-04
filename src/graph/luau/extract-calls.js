/**
 * Luau bindings, re-exports, delegate detection, calls, Roblox remotes, and type-ref extraction.
 */
import { contentHash, fileResidual } from "../../util/id.js";
import { enclosingDef } from "../extract/ast.js";
import {
    extractAccessChain,
    extractStringLiteral,
    isInsideNestedFunction,
    isInsideRequireCall,
    isLuauAstTypeContext,
    nodeLine,
    unwrapExpr,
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
    evalInstancePath,
    evalLuauCallPath,
    extractRequireSpec,
    instancePathToSpec,
} from "./instance-paths.js";
import { formatParseTimeoutWarning } from "../parse-timeout.js";
import {
    LUAU_GLOBAL_BUILTINS,
    LUAU_STDLIB_TABLES,
    extractTypeofRequires,
    maskLuauProtectedSpans,
    normalizeLuauForParse,
    parseLuauSyntaxTree,
} from "./normalize.js";
import {
    collectTypeAliasesAndFnReturns,
    inferExprModuleTarget,
    pushFunctionScopeTypes,
    recordAssignmentScopeTypes,
} from "./type-flow.js";

const CONSTRUCTOR_CALL_NAMES = new Set(["new", "create", "from", "default", "getInstance"]);
const REMOTE_CLASS_NAMES = new Set(["RemoteEvent", "BindableEvent", "RemoteFunction", "BindableFunction"]);
const REMOTE_EMIT_METHODS = new Set([
    "FireServer", "FireClient", "FireAllClients",
    "InvokeServer", "InvokeClient", "Fire", "Invoke",
]);
const REMOTE_SIGNAL_PROPS = new Set([
    "OnServerEvent", "OnClientEvent", "Event",
    "OnServerInvoke", "OnClientInvoke", "OnInvoke",
]);

function resolveLuauIdentModuleTarget(rhs, luauCtx) {
    const { instancePaths, isBarrelTarget, reqBindings } = luauCtx;
    if (rhs.text === "script")
        return { spec: "@self", chain: [] };
    if (reqBindings.has(rhs.text)) {
        const b = reqBindings.get(rhs.text);
        return { spec: b.spec, barrel: b.barrel, chain: [...(b.chain ?? [])] };
    }
    const inst = evalInstancePath(rhs, instancePaths, isBarrelTarget);
    return inst ? { spec: instancePathToSpec(inst), chain: [] } : null;
}

function resolveLuauDotModuleTarget(rhs, luauCtx) {
    const { instancePaths, isBarrelTarget, isPrimaryTable, reqBindings, submodules } = luauCtx;
    const tbl = rhs.childForFieldName("table");
    const fld = rhs.childForFieldName("field");
    if (!tbl || !fld)
        return null;
    const tblSpec = extractRequireSpec(tbl, instancePaths, isBarrelTarget);
    if (tblSpec)
        return { spec: tblSpec, chain: [fld.text] };
    const chain = extractAccessChain(rhs);
    if (!chain || chain.length < 2)
        return null;
    if (reqBindings.has(chain[0])) {
        const b = reqBindings.get(chain[0]);
        return { spec: b.spec, barrel: b.barrel, chain: [...(b.chain ?? []), ...chain.slice(1)] };
    }
    if (isBarrelTarget(chain[0]))
        return { barrel: true, chain: chain.slice(1) };
    if (isPrimaryTable(chain[0]) && submodules[chain[1]]) {
        const sm = submodules[chain[1]];
        return { spec: sm.spec, barrel: sm.barrel, chain: [...(sm.chain ?? []), ...chain.slice(2)] };
    }
    return null;
}

function resolveLuauCallModuleTarget(rhs, reqBindings) {
    const callee = unwrapExpr(rhs.childForFieldName("name"));
    if (callee?.type !== "dot_index_expression" && callee?.type !== "method_index_expression")
        return null;
    const tbl = callee.childForFieldName("table");
    const fld = callee.childForFieldName("field") ?? callee.childForFieldName("method");
    if (tbl?.type !== "identifier" || !CONSTRUCTOR_CALL_NAMES.has(fld?.text) || !reqBindings.has(tbl.text))
        return null;
    const b = reqBindings.get(tbl.text);
    return { spec: b.spec, barrel: b.barrel, chain: [...(b.chain ?? [])] };
}

function resolveLuauRhsModuleTarget(rawRhs, luauCtx) {
    const rhs = unwrapExpr(rawRhs);
    if (!rhs)
        return null;
    if (rhs.type === "binary_expression")
        return resolveLuauRhsModuleTarget(rhs.namedChild(1), luauCtx) ?? resolveLuauRhsModuleTarget(rhs.namedChild(0), luauCtx);
    if (rhs.type === "if_expression") {
        for (let i = 1; i < rhs.namedChildCount; i++) {
            const hit = resolveLuauRhsModuleTarget(rhs.namedChild(i), luauCtx);
            if (hit)
                return hit;
        }
        return null;
    }
    const directSpec = extractRequireSpec(rhs, luauCtx.instancePaths, luauCtx.isBarrelTarget);
    if (directSpec)
        return { spec: directSpec, chain: [] };
    if (rhs.type === "identifier")
        return resolveLuauIdentModuleTarget(rhs, luauCtx);
    if (rhs.type === "dot_index_expression")
        return resolveLuauDotModuleTarget(rhs, luauCtx);
    if (rhs.type === "function_call")
        return resolveLuauCallModuleTarget(rhs, luauCtx.reqBindings);
    return null;
}

function recordSingleLuauTableField(f, prefixChain, isBarrel, isPrimaryTarget, tblVarName, luauCtx) {
    const { instancePaths, isBarrelTarget, instanceExports, submodules, barrelExports } = luauCtx;
    const k = f.childForFieldName("name")?.text;
    const v = unwrapExpr(f.childForFieldName("value"));
    if (!k || !v)
        return;
    const fullKey = prefixChain.length > 0 ? `${prefixChain.join(".")}.${k}` : k;
    if (isPrimaryTarget && v.type === "identifier")
        exportLuauLocalAlias(luauCtx, fullKey, v.text, f);
    const instPath = evalInstancePath(v, instancePaths, isBarrelTarget);
    if (instPath) {
        if (tblVarName)
            instancePaths.set(`${tblVarName}.${fullKey}`, instPath);
        const instSpec = instancePathToSpec(instPath);
        if (instSpec && (isPrimaryTarget || isBarrel))
            instanceExports[fullKey] = instSpec;
    }
    const modTarget = resolveLuauRhsModuleTarget(v, luauCtx);
    const subTbl = modTarget ? null : unwrapTableConstructor(v);
    if (modTarget) {
        if (isPrimaryTarget)
            submodules[fullKey] = modTarget;
        if (isBarrel)
            barrelExports[fullKey] = modTarget;
    }
    else if (subTbl) {
        recordLuauTableFields(subTbl, [...prefixChain, k], isBarrel, isPrimaryTarget, tblVarName, luauCtx);
    }
}

function recordLuauTableFields(tblNode, prefixChain, isBarrel, isPrimaryTarget, tblVarName, luauCtx) {
    for (let i = 0; i < tblNode.namedChildCount; i++) {
        const f = tblNode.namedChild(i);
        if (f?.type === "field")
            recordSingleLuauTableField(f, prefixChain, isBarrel, isPrimaryTarget, tblVarName, luauCtx);
    }
}

function detectInstanceNewRemoteClass(rhs) {
    const uw = unwrapExpr(rhs);
    if (uw?.type !== "function_call")
        return null;
    const callee = unwrapExpr(uw.childForFieldName("name"));
    const chain = extractAccessChain(callee);
    if (chain?.length !== 2 || chain[0] !== "Instance" || chain[1] !== "new")
        return null;
    const cls = extractStringLiteral(uw.childForFieldName("arguments"));
    return cls && REMOTE_CLASS_NAMES.has(cls) ? cls : null;
}

function scanLuauIdentAssignment(lhs, rhs, stmtNode, luauCtx) {
    const { instancePaths, isBarrelTarget, isPrimaryTable, isRootInit, isGetfenvModule, reqBindings, localTables, submodules, remoteVars } = luauCtx;
    const instPath = evalInstancePath(rhs, instancePaths, isBarrelTarget);
    if (instPath)
        instancePaths.set(lhs.text, instPath);
    const remoteCls = detectInstanceNewRemoteClass(rhs);
    if (remoteCls)
        remoteVars.set(lhs.text, { remoteClass: remoteCls, name: null });
    const modTarget = resolveLuauRhsModuleTarget(rhs, luauCtx);
    if (modTarget) {
        reqBindings.set(lhs.text, { ...modTarget, declStartIndex: lhs.startIndex });
        const isLocalStmt = stmtNode.text.trimStart().startsWith("local ");
        if (isGetfenvModule && !isLocalStmt && !isInsideNestedFunction(stmtNode)) {
            submodules[lhs.text] = modTarget;
        }
    }
    const tblNode = unwrapTableConstructor(rhs);
    if (tblNode) {
        localTables.add(lhs.text);
        recordLuauTableFields(tblNode, [], isBarrelTarget(lhs.text) || isRootInit, isPrimaryTable(lhs.text), lhs.text, luauCtx);
    }
}

function recordRemoteInvokeCallback(lhsChain, stmtNode, luauCtx) {
    const prop = lhsChain[lhsChain.length - 1];
    if (!REMOTE_SIGNAL_PROPS.has(prop))
        return;
    const objChain = lhsChain.slice(0, -1);
    const channel = resolveRemoteChannelName(objChain, luauCtx);
    if (!channel)
        return;
    const enc = enclosingDef(luauCtx.defs, stmtNode.startIndex);
    const line = nodeLine(stmtNode);
    luauCtx.rawEdges.push({
        source: enc ? enc.id : luauCtx.rel,
        relation: "roblox_remote_listen",
        channel,
        file: luauCtx.rel,
        ...(line ? { line, sites: [line] } : {}),
    });
}

function recordLuauMemberExports(lhsChain, rhs, stmtNode, luauCtx) {
    const { isBarrelTarget, isPrimaryTable, submodules, barrelExports } = luauCtx;
    const isBarrel = isBarrelTarget(lhsChain[0]);
    const isPrim = isPrimaryTable(lhsChain[0]);
    const subChain = lhsChain.slice(1);
    const key = subChain.join(".");
    const modTarget = resolveLuauRhsModuleTarget(rhs, luauCtx);
    if (modTarget) {
        if (isPrim)
            submodules[key] = modTarget;
        if (isBarrel)
            barrelExports[key] = modTarget;
        return;
    }
    const tblNode = unwrapTableConstructor(rhs);
    if (tblNode && (isPrim || isBarrel)) {
        recordLuauTableFields(tblNode, subChain, isBarrel, isPrim, lhsChain[0], luauCtx);
        return;
    }
    const unwRhs = unwrapExpr(rhs);
    if (isPrim && unwRhs?.type === "identifier")
        exportLuauLocalAlias(luauCtx, key, unwRhs.text, stmtNode);
}

function scanLuauMemberAssignment(lhs, rhs, stmtNode, luauCtx) {
    const { instancePaths, isBarrelTarget, isPrimaryTable, instanceExports, remoteVars } = luauCtx;
    const lhsChain = extractAccessChain(lhs);
    if (!lhsChain || lhsChain.length < 2)
        return;
    if (lhsChain.length === 2 && lhsChain[1] === "Name" && remoteVars.has(lhsChain[0])) {
        const nameVal = extractStringLiteral(rhs);
        if (nameVal)
            remoteVars.get(lhsChain[0]).name = nameVal;
    }
    recordRemoteInvokeCallback(lhsChain, stmtNode, luauCtx);
    const subChain = lhsChain.slice(1);
    if (subChain.length === 0)
        return;
    const key = subChain.join(".");
    const isBarrel = isBarrelTarget(lhsChain[0]);
    const isPrim = isPrimaryTable(lhsChain[0]);
    if (key === "__index" && isPrim && unwrapExpr(rhs)?.text !== lhsChain[0]) {
        const delTarget = resolveLuauRhsModuleTarget(rhs, luauCtx);
        if (delTarget)
            luauCtx.delegateTargets.push({ ...delTarget, line: nodeLine(stmtNode) });
    }
    const instPath = evalInstancePath(rhs, instancePaths, isBarrelTarget);
    if (instPath) {
        instancePaths.set(lhsChain.join("."), instPath);
        const instSpec = instancePathToSpec(instPath);
        if (instSpec && (isPrim || isBarrel))
            instanceExports[key] = instSpec;
    }
    recordLuauMemberExports(lhsChain, rhs, stmtNode, luauCtx);
}

function scanLuauAssignmentPair(lhs, rhs, stmtNode, luauCtx) {
    if (lhs.type === "identifier")
        scanLuauIdentAssignment(lhs, rhs, stmtNode, luauCtx);
    else
        scanLuauMemberAssignment(lhs, rhs, stmtNode, luauCtx);
}

function recordLuauBindingFunctionCall(n, luauCtx) {
    const { rel, rawEdges, instancePaths, isBarrelTarget, lines, defs } = luauCtx;
    const line = nodeLine(n);
    const spec = extractRequireSpec(n, instancePaths, isBarrelTarget);
    if (spec) {
        const typeOnly = isLuauAstTypeContext(n, lines);
        rawEdges.push({
            source: rel,
            relation: "imports",
            specifier: spec,
            file: rel,
            ...(line ? { line, sites: [line] } : {}),
            ...(typeOnly ? { typeOnly: true } : {}),
        });
        return;
    }
    if (isInsideRequireCall(n))
        return;
    const callee = n.childForFieldName("name");
    const mth = callee?.type === "method_index_expression" ? callee.childForFieldName("method")?.text : null;
    if (mth !== "WaitForChild" && mth !== "FindFirstChild" && mth !== "GetService")
        return;
    const instSpec = instancePathToSpec(evalLuauCallPath(n, instancePaths, isBarrelTarget, luauCtx.paramNames));
    if (!instSpec)
        return;
    const enc = enclosingDef(defs, n.startIndex);
    rawEdges.push({
        source: enc ? enc.id : rel,
        relation: "instance_ref",
        specifier: instSpec,
        file: rel,
        ...(line ? { line, sites: [line] } : {}),
    });
}

function recordLuauChunkReturn(n, luauCtx) {
    const { isRootInit, stem } = luauCtx;
    const val = unwrapExpr(n.namedChild(0)?.namedChild(0));
    const retTbl = unwrapTableConstructor(val);
    if (val?.type === "function_definition") {
        appendLuauDef(luauCtx, stem, "function", val, true);
        return;
    }
    if (retTbl) {
        recordLuauTableFields(retTbl, [], isRootInit, true, null, luauCtx);
        return;
    }
    if (val?.type === "function_call") {
        const argTbl = unwrapTableConstructor(val.childForFieldName("arguments")?.namedChild(0));
        if (argTbl)
            recordLuauTableFields(argTbl, [], isRootInit, true, null, luauCtx);
    }
}

function scanLuauBindings(n, luauCtx) {
    if (n.type === "function_call") {
        recordLuauBindingFunctionCall(n, luauCtx);
    }
    else if (n.type === "assignment_statement") {
        const vars = n.namedChild(0);
        const exprs = n.namedChild(1);
        if (vars?.type === "variable_list" && exprs?.type === "expression_list") {
            const count = Math.min(vars.namedChildCount, exprs.namedChildCount);
            for (let i = 0; i < count; i++) {
                const lhs = vars.namedChild(i);
                const rhs = exprs.namedChild(i);
                if (lhs && rhs)
                    scanLuauAssignmentPair(lhs, rhs, n, luauCtx);
            }
        }
    }
    else if (n.type === "return_statement" && n.parent?.type === "chunk") {
        recordLuauChunkReturn(n, luauCtx);
    }
    for (let i = 0; i < n.namedChildCount; i++)
        scanLuauBindings(n.namedChild(i), luauCtx);
}

function resolveDirectReqBindingSpec(val, reqBindings) {
    if (val?.type !== "identifier" || !reqBindings.has(val.text))
        return null;
    const b = reqBindings.get(val.text);
    return b.spec && (!b.chain || b.chain.length === 0) ? b.spec : null;
}

function matchLuauDelegateNode(n, luauCtx) {
    const { reqBindings } = luauCtx;
    if (n.type === "return_statement" && n.parent?.type === "chunk") {
        const val = unwrapExpr(n.namedChild(0)?.namedChild(0));
        const direct = resolveDirectReqBindingSpec(val, reqBindings);
        if (direct)
            return { spec: direct, chain: [], line: nodeLine(n) };
        return null;
    }
    if (n.type === "field") {
        if (n.childForFieldName("name")?.text !== "__index")
            return null;
        const target = resolveLuauRhsModuleTarget(n.childForFieldName("value"), luauCtx);
        return target ? { ...target, line: nodeLine(n) } : null;
    }
    if (n.type === "function_call") {
        const callee = unwrapExpr(n.childForFieldName("name"));
        if (callee?.type === "identifier" && callee.text === "setmetatable") {
            const secondArg = unwrapExpr(n.childForFieldName("arguments")?.namedChild(1));
            const direct = resolveDirectReqBindingSpec(secondArg, reqBindings);
            if (direct)
                return { spec: direct, chain: [], line: nodeLine(n) };
            const target = resolveLuauRhsModuleTarget(secondArg, luauCtx);
            return target ? { ...target, line: nodeLine(n) } : null;
        }
    }
    return null;
}

function findLuauDelegateTarget(n, luauCtx) {
    let found = matchLuauDelegateNode(n, luauCtx);
    for (let i = 0; i < n.namedChildCount; i++) {
        const childTarget = findLuauDelegateTarget(n.namedChild(i), luauCtx);
        if (childTarget)
            found = childTarget;
    }
    if (!found && luauCtx.delegateTargets.length > 0)
        return luauCtx.delegateTargets[luauCtx.delegateTargets.length - 1];
    return found;
}

function recordSingleLuauReexportField(n, luauCtx) {
    const { rel, reqBindings, defNameAt, rawEdges, isPrimaryTable } = luauCtx;
    const fname = n.childForFieldName("name");
    const fval = unwrapExpr(n.childForFieldName("value"));
    if (fname?.type !== "identifier" || fval?.type !== "dot_index_expression")
        return;
    const chain = extractAccessChain(fval);
    if (!chain || chain.length !== 2 || !reqBindings.has(chain[0]))
        return;
    const b = reqBindings.get(chain[0]);
    if (!b.spec || (b.chain && b.chain.length > 0))
        return;
    const tblCtx = enclosingTableContext(n, isPrimaryTable);
    if (tblCtx && !tblCtx.exported)
        return;
    const symName = tblCtx?.prefix ? `${tblCtx.prefix}.${fname.text}` : fname.text;
    defNameAt.add(fname.startIndex);
    const d = appendLuauDef(luauCtx, symName, "function", n, true);
    if (!d)
        return;
    const line = nodeLine(n);
    rawEdges.push({
        source: d.id,
        relation: "calls",
        file: rel,
        specifier: b.spec,
        chain: [chain[1]],
        name: chain[1],
        ...(line ? { line, sites: [line] } : {}),
    });
}

function scanLuauReexports(n, luauCtx) {
    if (n.type === "field" && !isInsideNestedFunction(n))
        recordSingleLuauReexportField(n, luauCtx);
    for (let i = 0; i < n.namedChildCount; i++)
        scanLuauReexports(n.namedChild(i), luauCtx);
}

function resolveRemoteChannelName(objChain, luauCtx) {
    if (!objChain || objChain.length === 0)
        return null;
    const head = objChain[0];
    if (luauCtx.remoteVars.has(head)) {
        const rv = luauCtx.remoteVars.get(head);
        if (rv.name)
            return `remote:${rv.name}`;
    }
    const inst = luauCtx.instancePaths.get(objChain.join(".")) ?? luauCtx.instancePaths.get(head);
    if (inst) {
        const parts = [...inst.parts, ...objChain.slice(1)];
        const leaf = parts[parts.length - 1];
        if (leaf && leaf !== "Event" && leaf !== "OnServerEvent" && leaf !== "OnClientEvent")
            return inst.base === "root" ? `@root/${parts.join("/")}` : leaf;
    }
    return null;
}

function maybeRecordRobloxRemoteCall(chain, line, at, luauCtx) {
    if (!chain || chain.length < 2)
        return;
    const leaf = chain[chain.length - 1];
    const enc = enclosingDef(luauCtx.defs, at);
    const source = enc ? enc.id : luauCtx.rel;
    if (REMOTE_EMIT_METHODS.has(leaf)) {
        const channel = resolveRemoteChannelName(chain.slice(0, -1), luauCtx);
        if (channel) {
            luauCtx.rawEdges.push({
                source,
                relation: "roblox_remote_emit",
                channel,
                file: luauCtx.rel,
                ...(line ? { line, sites: [line] } : {}),
            });
        }
    }
    else if ((leaf === "Connect" || leaf === "Once") && chain.length >= 3 && REMOTE_SIGNAL_PROPS.has(chain[chain.length - 2])) {
        const channel = resolveRemoteChannelName(chain.slice(0, -2), luauCtx);
        if (channel) {
            luauCtx.rawEdges.push({
                source,
                relation: "roblox_remote_listen",
                channel,
                file: luauCtx.rel,
                ...(line ? { line, sites: [line] } : {}),
            });
        }
    }
}

function recordLuauBareCall(name, at, line, extra, luauCtx) {
    const { defNameAt, reqBindings, rawCalls } = luauCtx;
    if (defNameAt.has(at))
        return;
    const b = reqBindings.get(name);
    if (b) {
        const leaf = b.chain?.length ? b.chain[b.chain.length - 1] : name;
        rawCalls.push({
            at,
            line,
            name: leaf,
            specifier: b.spec,
            barrel: b.barrel,
            chain: b.chain ?? [],
            directModuleCall: !b.chain || b.chain.length === 0,
            ...extra,
        });
    }
    else if (!LUAU_GLOBAL_BUILTINS.has(name)) {
        rawCalls.push({ at, line, name, ...extra });
    }
}

function recordLuauScopedTargetCall(scopedTarget, t0, leaf, chain, at, line, extra, rawCalls) {
    if (scopedTarget.isUntypedOrPrimitive) {
        rawCalls.push({ at, line, name: leaf, recvName: t0, chain: chain.slice(1), sameFileOnly: true, noFallback: true, ...extra });
        return true;
    }
    if (scopedTarget.spec || scopedTarget.barrel || scopedTarget.callReturnOf) {
        rawCalls.push({
            at,
            line,
            name: leaf,
            specifier: scopedTarget.spec,
            barrel: scopedTarget.barrel,
            chain: [...(scopedTarget.chain ?? []), ...chain.slice(1)],
            ...(scopedTarget.callReturnOf ? { callReturnOf: scopedTarget.callReturnOf } : {}),
            ...(scopedTarget.chainedVia ? { chainedVia: scopedTarget.chainedVia } : {}),
            ...extra,
        });
        return true;
    }
    if (scopedTarget.sameFileClass) {
        rawCalls.push({
            at,
            line,
            name: `${scopedTarget.sameFileClass}.${chain.slice(1).join(".")}`,
            fallbackName: chain.slice(1).join("."),
            sameFileOnly: true,
            noFallback: true,
            ...extra,
        });
        return true;
    }
    return false;
}

function recordLuauKnownChainCall(t0, leaf, chain, at, line, extra, luauCtx) {
    const { reqBindings, rawCalls, isBarrelTarget, isPrimaryTable, submodules, paramNames, localTables } = luauCtx;
    if (isBarrelTarget(t0)) {
        rawCalls.push({ at, line, name: leaf, barrel: true, chain: chain.slice(1), ...extra });
        return true;
    }
    if (reqBindings.has(t0)) {
        const b = reqBindings.get(t0);
        rawCalls.push({ at, line, name: leaf, specifier: b.spec, barrel: b.barrel, chain: [...(b.chain ?? []), ...chain.slice(1)], ...extra });
        return true;
    }
    if (isPrimaryTable(t0) && chain.length >= 2 && submodules[chain[1]]) {
        const sm = submodules[chain[1]];
        const fullChain = [...(sm.chain ?? []), ...chain.slice(2)];
        rawCalls.push({ at, line, name: leaf, specifier: sm.spec, barrel: sm.barrel, chain: fullChain, directModuleCall: fullChain.length === 0, ...extra });
        return true;
    }
    if (paramNames.has(t0) && chain.length >= 2) {
        rawCalls.push({ at, line, name: leaf, barrel: true, recvName: t0, chain: chain.slice(1), fallbackSameFile: true, ...extra });
        return true;
    }
    if (t0 === "self" || isPrimaryTable(t0)) {
        rawCalls.push({ at, line, name: chain.slice(1).join("."), fallbackName: leaf, sameFileOnly: true, ...extra });
        return true;
    }
    if (localTables.has(t0)) {
        rawCalls.push({ at, line, name: chain.join("."), fallbackName: leaf, sameFileOnly: true, noFallback: true, ...extra });
        return true;
    }
    return false;
}

function recordLuauChainCall(luauCtx, chain, at, line, extra = {}, scopeTypes = null) {
    if (!chain || chain.length === 0)
        return;
    if (chain.length === 1) {
        recordLuauBareCall(chain[0], at, line, extra, luauCtx);
        return;
    }
    const t0 = chain[0];
    const leaf = chain[chain.length - 1];
    if (LUAU_STDLIB_TABLES.has(t0))
        return;
    maybeRecordRobloxRemoteCall(chain, line, at, luauCtx);
    const scopedTarget = scopeTypes?.get(t0);
    if (scopedTarget && recordLuauScopedTargetCall(scopedTarget, t0, leaf, chain, at, line, extra, luauCtx.rawCalls))
        return;
    if (recordLuauKnownChainCall(t0, leaf, chain, at, line, extra, luauCtx))
        return;
    luauCtx.rawCalls.push({ at, line, name: leaf, recvName: t0, chain: chain.slice(1), sameFileOnly: true, ...extra });
}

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

function inspectLuauCallArguments(args, callee, luauCtx, scopeTypes) {
    const { sameFileFnNames, reqBindings } = luauCtx;
    const calleeChain = extractAccessChain(callee);
    const calleeKey = calleeChain ? calleeChain.join(".") : "";
    const calleeLeaf = calleeChain ? calleeChain[calleeChain.length - 1] : "";
    const isHigherOrder = HIGHER_ORDER_CALL_KEYS.has(calleeKey) || HIGHER_ORDER_CALL_LEAVES.has(calleeLeaf);
    for (let i = 0; i < args.namedChildCount; i++) {
        const arg = unwrapExpr(args.namedChild(i));
        if (!arg)
            continue;
        if (arg.type === "identifier" && (sameFileFnNames.has(arg.text) || reqBindings.has(arg.text))) {
            recordLuauChainCall(luauCtx, [arg.text], arg.startIndex, nodeLine(arg), { sameFileOnly: !reqBindings.has(arg.text) }, scopeTypes);
        }
        else if (isHigherOrder && arg.type === "dot_index_expression") {
            const argChain = extractAccessChain(arg);
            if (argChain && argChain.length >= 2)
                recordLuauChainCall(luauCtx, argChain, arg.startIndex, nodeLine(arg), {}, scopeTypes);
        }
    }
}

function inspectLuauGetChildrenCall(n, callee, luauCtx) {
    if (callee.type !== "method_index_expression" || callee.childForFieldName("method")?.text !== "GetChildren")
        return;
    const tbl = callee.childForFieldName("table");
    const dirSpec = instancePathToSpec(evalInstancePath(tbl, luauCtx.instancePaths, luauCtx.isBarrelTarget));
    if (!dirSpec)
        return;
    const enc = enclosingDef(luauCtx.defs, n.startIndex);
    const line = nodeLine(n);
    luauCtx.rawEdges.push({
        source: luauCtx.rel,
        callerId: enc ? enc.id : luauCtx.rel,
        relation: "imports_children",
        specifier: dirSpec,
        file: luauCtx.rel,
        ...(line ? { line, sites: [line] } : {}),
    });
}

function inspectLuauInlineRequireCallee(callee, luauCtx) {
    if (callee.type === "function_call") {
        const reqSpec = extractRequireSpec(callee, luauCtx.instancePaths, luauCtx.isBarrelTarget);
        if (reqSpec) {
            luauCtx.rawCalls.push({
                at: callee.startIndex,
                line: nodeLine(callee),
                name: luauCtx.stem,
                specifier: reqSpec,
                chain: [],
                directModuleCall: true,
            });
        }
        return;
    }
    if (callee.type !== "dot_index_expression" && callee.type !== "method_index_expression")
        return;
    const tbl = callee.childForFieldName("table");
    const fld = callee.childForFieldName("field") ?? callee.childForFieldName("method");
    const reqSpec = extractRequireSpec(tbl, luauCtx.instancePaths, luauCtx.isBarrelTarget);
    if (reqSpec && fld) {
        luauCtx.rawCalls.push({
            at: fld.startIndex,
            line: nodeLine(fld),
            name: fld.text,
            specifier: reqSpec,
            chain: [fld.text],
        });
    }
}

function inspectLuauReceiverExprCall(callee, luauCtx, scopeTypes) {
    if (callee.type !== "dot_index_expression" && callee.type !== "method_index_expression")
        return false;
    const recvNode = callee.childForFieldName("table");
    const fld = callee.childForFieldName("field") ?? callee.childForFieldName("method");
    if (!recvNode || !fld)
        return false;
    const recvTarget = inferExprModuleTarget(recvNode, luauCtx, scopeTypes);
    if (!recvTarget || recvTarget.isUntypedOrPrimitive)
        return false;
    const at = fld.startIndex;
    const line = nodeLine(fld);
    if (recvTarget.sameFileClass) {
        luauCtx.rawCalls.push({
            at,
            line,
            name: `${recvTarget.sameFileClass}.${fld.text}`,
            fallbackName: fld.text,
            sameFileOnly: true,
            noFallback: true,
        });
        return true;
    }
    if (recvTarget.spec || recvTarget.barrel || recvTarget.callReturnOf) {
        luauCtx.rawCalls.push({
            at,
            line,
            name: fld.text,
            specifier: recvTarget.spec,
            barrel: recvTarget.barrel,
            chain: [...(recvTarget.chain ?? []), fld.text],
            ...(recvTarget.callReturnOf ? { callReturnOf: recvTarget.callReturnOf } : {}),
            ...(recvTarget.chainedVia ? { chainedVia: recvTarget.chainedVia } : {}),
        });
        return true;
    }
    return false;
}

function inspectLuauFunctionCall(n, luauCtx, scopeTypes) {
    const rawCallee = n.childForFieldName("name");
    const callee = unwrapExpr(rawCallee);
    const args = n.childForFieldName("arguments");
    if (!callee)
        return;
    inspectLuauGetChildrenCall(n, callee, luauCtx);
    inspectLuauInlineRequireCallee(callee, luauCtx);
    const chain = extractAccessChain(callee);
    const hasCastOrComplexReceiver =
        !chain ||
        ((callee.type === "dot_index_expression" || callee.type === "method_index_expression") &&
            (callee.childForFieldName("table")?.type === "parenthesized_expression" ||
             callee.childForFieldName("table")?.type === "cast_expression"));

    if (hasCastOrComplexReceiver) {
        if (!inspectLuauReceiverExprCall(callee, luauCtx, scopeTypes) && chain) {
            const tok = callee.childForFieldName?.("field") ?? callee.childForFieldName?.("method") ?? callee;
            recordLuauChainCall(luauCtx, chain, tok.startIndex, nodeLine(tok), {}, scopeTypes);
        }
    }
    else if (chain) {
        const tok = callee.childForFieldName?.("field") ?? callee.childForFieldName?.("method") ?? callee;
        const at = tok.startIndex;
        const line = nodeLine(tok);
        recordLuauChainCall(luauCtx, chain, at, line, {}, scopeTypes);
        const last = chain[chain.length - 1];
        if ((last === "new" || last === "create") && chain.length >= 2 && !LUAU_STDLIB_TABLES.has(chain[0]) && args) {
            const className = extractStringLiteral(args);
            if (className && /^[A-Z][A-Za-z0-9_]*$/.test(className))
                luauCtx.rawCalls.push({ at, line, name: last, factoryClass: className });
        }
    }
    if (args)
        inspectLuauCallArguments(args, callee, luauCtx, scopeTypes);
}

const LUAU_TYPE_PARENT_TYPES = new Set([
    "union_type",
    "intersection_type",
    "optional_type",
    "object_field_type",
    "object_type",
]);

function isBareLuauTypeIdentifier(n, p) {
    if (!p)
        return false;
    const pt = p.type;
    if (LUAU_TYPE_PARENT_TYPES.has(pt))
        return true;
    if (pt === "type_definition" || pt === "function_declaration" || pt === "function_definition")
        return p.childForFieldName("name")?.id !== n.id;
    if (pt === "parameter")
        return p.namedChildCount >= 2 && p.namedChild(1)?.id === n.id;
    if (pt === "generic_type")
        return !(p.parent?.type === "type_definition" && p.parent.childForFieldName("name")?.id === p.id);
    return pt === "cast_expression" && p.namedChild(1)?.id === n.id;
}

function scanLuauFieldTypeRef(n, luauCtx) {
    const mod = n.namedChild(0);
    const tname = n.namedChild(1);
    if (mod?.type !== "identifier" || tname?.type !== "identifier" || luauCtx.defNameAt.has(tname.startIndex))
        return;
    const b = luauCtx.reqBindings.get(mod.text);
    const line = nodeLine(tname);
    if (b) {
        luauCtx.typeUsedReqVars.add(mod.text);
        luauCtx.rawRefs.push({ at: tname.startIndex, line, name: tname.text, specifier: b.spec, barrel: b.barrel, chain: [...(b.chain ?? []), tname.text] });
    }
    else {
        luauCtx.rawRefs.push({ at: tname.startIndex, line, name: tname.text });
    }
}

function scanLuauIdentifierUsage(n, luauCtx) {
    const { defNameAt, reqBindings, rawRefs } = luauCtx;
    if (defNameAt.has(n.startIndex))
        return;
    const p = n.parent;
    const isMemberKey = (p?.type === "dot_index_expression" || p?.type === "method_index_expression") && p.childForFieldName("table")?.id !== n.id;
    const isFieldKey = p?.type === "field" && p.childForFieldName("name")?.id === n.id;
    const reqBound = !(isMemberKey || isFieldKey) ? reqBindings.get(n.text) : undefined;
    if (reqBound && n.startIndex !== reqBound.declStartIndex) {
        if (p?.type === "field_type" || isLuauAstTypeContext(n, luauCtx.lines))
            luauCtx.typeUsedReqVars.add(n.text);
        else
            luauCtx.runtimeUsedReqVars.add(n.text);
    }
    if (isBareLuauTypeIdentifier(n, p)) {
        const b = reqBindings.get(n.text);
        const line = nodeLine(n);
        if (b && b.chain && b.chain.length > 0)
            rawRefs.push({ at: n.startIndex, line, name: b.chain[b.chain.length - 1], specifier: b.spec, barrel: b.barrel, chain: b.chain });
        else
            rawRefs.push({ at: n.startIndex, line, name: n.text });
    }
}

function scanLuauCallsAndTypes(n, luauCtx, scopeTypes) {
    let activeScope = scopeTypes;
    if (n.type === "function_declaration" || n.type === "function_definition") {
        activeScope = pushFunctionScopeTypes(n, luauCtx, scopeTypes);
    }
    else if (n.type === "assignment_statement") {
        recordAssignmentScopeTypes(n, luauCtx, activeScope);
    }
    else if (n.type === "function_call") {
        inspectLuauFunctionCall(n, luauCtx, activeScope);
    }
    else if (n.type === "field") {
        const fval = unwrapExpr(n.childForFieldName("value"));
        if (fval?.type === "identifier" && luauCtx.sameFileFnNames.has(fval.text))
            luauCtx.rawCalls.push({ at: fval.startIndex, line: nodeLine(fval), name: fval.text, sameFileOnly: true });
    }
    else if (n.type === "field_type") {
        scanLuauFieldTypeRef(n, luauCtx);
    }
    else if (n.type === "identifier") {
        scanLuauIdentifierUsage(n, luauCtx);
    }
    for (let i = 0; i < n.namedChildCount; i++)
        scanLuauCallsAndTypes(n.namedChild(i), luauCtx, activeScope);
}

function markTypeOnlyLuauImports(luauCtx) {
    const { rawEdges, reqBindings, typeUsedReqVars, runtimeUsedReqVars } = luauCtx;
    const typeOnlySpecs = new Set();
    const runtimeSpecs = new Set();
    for (const [varName, b] of reqBindings) {
        if (!b.spec)
            continue;
        if (runtimeUsedReqVars.has(varName))
            runtimeSpecs.add(b.spec);
        else if (typeUsedReqVars.has(varName) && (!b.chain || b.chain.length === 0))
            typeOnlySpecs.add(b.spec);
    }
    for (const e of rawEdges) {
        if (e.relation === "imports" && e.specifier && typeOnlySpecs.has(e.specifier) && !runtimeSpecs.has(e.specifier))
            e.typeOnly = true;
    }
}

function finalizeLuauRawEdges(luauCtx) {
    const { rel, defs, rawCalls, rawRefs, rawEdges } = luauCtx;
    markTypeOnlyLuauImports(luauCtx);
    for (const c of rawCalls) {
        const enc = enclosingDef(defs, c.at);
        const sites = c.line ? [c.line] : undefined;
        rawEdges.push({
            source: enc ? enc.id : rel,
            relation: "calls",
            file: rel,
            name: c.name,
            fallbackName: c.fallbackName,
            specifier: c.specifier,
            barrel: c.barrel,
            recvName: c.recvName,
            chain: c.chain,
            chainedVia: c.chainedVia,
            callReturnOf: c.callReturnOf,
            factoryClass: c.factoryClass,
            sameFileOnly: c.sameFileOnly,
            fallbackSameFile: c.fallbackSameFile,
            directModuleCall: c.directModuleCall,
            noFallback: c.noFallback,
            ...(c.line ? { line: c.line } : {}),
            ...(sites ? { sites } : {}),
        });
    }
    for (const r of rawRefs) {
        const enc = enclosingDef(defs, r.at);
        const sites = r.line ? [r.line] : undefined;
        rawEdges.push({
            source: enc ? enc.id : rel,
            relation: "references",
            file: rel,
            name: r.name,
            specifier: r.specifier,
            barrel: r.barrel,
            chain: r.chain,
            typeOnly: true,
            ...(r.line ? { line: r.line } : {}),
            ...(sites ? { sites } : {}),
        });
    }
}

function resolveTypeofRequireSpec(tr, luauCtx, entry, tsMod) {
    if (tr.spec)
        return tr.spec;
    if (!tr.argExpr)
        return null;
    const snippetTree = parseLuauSyntaxTree(`return require(${tr.argExpr})`, entry, tsMod);
    if (!snippetTree)
        return null;
    try {
        const retStmt = snippetTree.rootNode.namedChild(0);
        const callNode = retStmt?.namedChild(0)?.namedChild(0);
        return extractRequireSpec(callNode, luauCtx.instancePaths, luauCtx.isBarrelTarget);
    }
    finally {
        snippetTree.delete?.();
    }
}

function applyLuauTypeofRequires(typeofReqs, luauCtx, entry, tsMod) {
    const { rel, rawEdges } = luauCtx;
    for (const tr of typeofReqs) {
        const spec = resolveTypeofRequireSpec(tr, luauCtx, entry, tsMod);
        if (!spec)
            continue;
        rawEdges.push({
            source: rel,
            relation: "imports",
            specifier: spec,
            file: rel,
            ...(tr.line ? { line: tr.line, sites: [tr.line] } : {}),
            ...(tr.typeOnly ? { typeOnly: true } : {}),
        });
        if (tr.field)
            luauCtx.submodules[tr.field] = { spec, chain: [], ...(tr.typeOnly ? { typeOnly: true } : {}) };
    }
}

function attachLuauFileMetadata(fileNode, luauCtx, rootNode) {
    if (Object.keys(luauCtx.submodules).length > 0)
        fileNode.submodules = luauCtx.submodules;
    if (Object.keys(luauCtx.barrelExports).length > 0)
        fileNode.barrelExports = luauCtx.barrelExports;
    if (Object.keys(luauCtx.instanceExports).length > 0)
        fileNode.instanceExports = luauCtx.instanceExports;
    const delegateTarget = findLuauDelegateTarget(rootNode, luauCtx);
    if (!delegateTarget)
        return;
    if (delegateTarget.line)
        fileNode.delegateLine = delegateTarget.line;
    if (delegateTarget.spec && (!delegateTarget.chain || delegateTarget.chain.length === 0))
        fileNode.delegateSpec = delegateTarget.spec;
    else
        fileNode.delegateTarget = delegateTarget;
}

/** Extract Luau/Lua AST symbols and raw edge intents via offline WASM Tree-sitter. */
export function extractLuau(rel, rawSource, entry, tsMod) {
    const lines = rawSource.split("\n");
    const fileNode = {
        id: rel,
        name: rel.split("/").pop() ?? rel,
        kind: "file",
        path: rel,
        span: `L1-L${Math.max(1, lines.length)}`,
        signature: null,
        exported: true,
        origin: "generic",
        body_hash: contentHash(rawSource),
        chars: Buffer.byteLength(rawSource),
        summary_state: "pending",
        summary: null,
        crux: null,
    };
    const nodes = [fileNode];
    const rawEdges = [];
    if (!entry || !tsMod)
        return { nodes, rawEdges };

    const masked = maskLuauProtectedSpans(rawSource);
    const typeofReqs = extractTypeofRequires(masked.text, masked.saved);
    const parseMeta = {};
    const tree = parseLuauSyntaxTree(normalizeLuauForParse(rawSource, masked), entry, tsMod, parseMeta);
    if (!tree) {
        return {
            nodes,
            rawEdges,
            ...(parseMeta.timedOut ? { warning: formatParseTimeoutWarning(rel, parseMeta.timeoutMs) } : {}),
        };
    }

    try {
        const luauCtx = buildLuauExtractContext(rel, lines, fileNode, nodes, rawEdges, tree.rootNode);
        extractLuauQueryDefs(luauCtx, entry, tree.rootNode);
        scanLuauExtraDefs(tree.rootNode, luauCtx);
        scanLuauBindings(tree.rootNode, luauCtx);
        collectTypeAliasesAndFnReturns(tree.rootNode, luauCtx);
        applyLuauTypeofRequires(typeofReqs, luauCtx, entry, tsMod);
        attachLuauFileMetadata(fileNode, luauCtx, tree.rootNode);
        scanLuauReexports(tree.rootNode, luauCtx);
        for (const d of luauCtx.defs) {
            if (d.kind === "function" || d.kind === "method")
                luauCtx.sameFileFnNames.add(d.name);
        }
        scanLuauCallsAndTypes(tree.rootNode, luauCtx, new Map());
        finalizeLuauRawEdges(luauCtx);
    }
    finally {
        tree.delete?.();
    }
    fileNode.body_text = fileResidual(rawSource, nodes.slice(1));
    return { nodes, rawEdges };
}
