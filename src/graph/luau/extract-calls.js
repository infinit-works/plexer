import { enclosingDef, fileNode } from "../extract/ast.js";
import { parsePlain } from "../grammars.js";
import { formatParseTimeoutWarning } from "../parse-timeout.js";
import { readUses } from "../types/collect.js";
import { TYPE_LANGUAGES } from "../types/languages.js";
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
    LUAU_STDLIB_TABLES,
    maskLuauProtectedSpans,
    normalizeLuauForParse,
} from "./normalize.js";
import { collectTypeAliasesAndFnReturns } from "./type-flow.js";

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

const lineMeta = (line) => (line ? { line } : {});
const isLuauStdlibHead = (head) => LUAU_STDLIB_TABLES.has(head) || head === "vector";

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
            if (appendLuauDef(luauCtx, key, kind, decl.node, true, { isMemberDef: false, nameNode: decl.nameNode }))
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
            if (appendLuauDef(luauCtx, lhs.text, kind, whole, true, { nameNode: lhs })) {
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
            luauCtx.requireSpecs.set(n.id, spec);
            luauCtx.rawEdges.push({
                source: luauCtx.rel,
                relation: "imports",
                specifier: spec,
                file: luauCtx.rel,
                ...lineMeta(line),
                ...(isLuauAstTypeContext(n, luauCtx.lines) ? { typeOnly: true } : {}),
            });
        } else if (!isInsideRequireCall(n)) {
            const callee = n.childForFieldName("name");
            if (n.parent?.type === "chunk" && callee?.type === "function_call") {
                const rawInnerName = callee.childForFieldName("name");
                if (rawInnerName && unwrapExpr(rawInnerName) === rawInnerName) {
                    const innerSpec = extractRequireSpec(callee, luauCtx.instancePaths, luauCtx.isBarrelTarget);
                    if (innerSpec && (n.childForFieldName("arguments")?.namedChildCount ?? 0) >= 1)
                        luauCtx.directRequireCallSpecs.add(innerSpec);
                }
            }
            const mth = callee?.type === "method_index_expression" ? callee.childForFieldName("method")?.text : null;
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
                        luauCtx.reexportFieldStarts.add(n.startIndex);
                        luauCtx.rawEdges.push({
                            source: d.id,
                            relation: "calls",
                            file: luauCtx.rel,
                            specifier: b.spec,
                            chain: [chain[1]],
                            name: chain[1],
                            isAliasCall: true,
                            ...lineMeta(nodeLine(n)),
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

function recordRobloxCallSpecials(n, luauCtx, activeParams) {
    const callee = unwrapExpr(n.childForFieldName("name")),
        args = n.childForFieldName("arguments");
    if (!callee) return;
    if (callee.type === "method_index_expression" && callee.childForFieldName("method")?.text === "GetChildren") {
        const dirSpec = instancePathToSpec(
            evalInstancePath(
                callee.childForFieldName("table"),
                luauCtx.instancePaths,
                luauCtx.isBarrelTarget,
                activeParams,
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
    const chain = extractAccessChain(callee);
    if (!chain || chain.length < 2) return;
    recordLuauRemoteEvent(luauCtx, chain, n);
    const last = chain[chain.length - 1];
    if ((last === "new" || last === "create") && !isLuauStdlibHead(chain[0]) && args) {
        const cls = extractStringLiteral(args);
        if (cls && /^[A-Z][A-Za-z0-9_]*$/.test(cls)) {
            const tok = callee.childForFieldName?.("field") ?? callee.childForFieldName?.("method") ?? callee;
            luauCtx.rawEdges.push({
                source: enclosingDef(luauCtx.defs, tok.startIndex)?.id ?? luauCtx.rel,
                relation: "calls",
                file: luauCtx.rel,
                name: last,
                factoryClass: cls,
                ...lineMeta(nodeLine(tok)),
            });
        }
    }
}

/** Collects Roblox-specific signals (`:GetChildren()`, RemoteEvents, factoryClass) and type-only import usage. */
function scanLuauRobloxSpecials(n, luauCtx, scopeParams = luauCtx.paramNames) {
    let activeParams = scopeParams;
    if (n.type === "function_declaration" || n.type === "function_definition") {
        activeParams = extendLuauParamScope(n, scopeParams);
    } else if (n.type === "function_call") {
        recordRobloxCallSpecials(n, luauCtx, activeParams);
    } else if (n.type === "identifier" && !luauCtx.defNameAt.has(n.startIndex) && !isInsideRequireCall(n)) {
        const p = n.parent;
        const isPropKey =
            (p?.type === "dot_index_expression" && p.childForFieldName("field") === n) ||
            (p?.type === "method_index_expression" && p.childForFieldName("method") === n) ||
            (p?.type === "field" && p.childForFieldName("name") === n);
        const reqBound = !isPropKey && !activeParams.has(n.text) ? luauCtx.reqBindings.get(n.text) : undefined;
        if (reqBound && n.startIndex !== reqBound.declStartIndex) {
            const isTypeUse = p?.type === "field_type" || isLuauAstTypeContext(n, luauCtx.lines);
            (isTypeUse ? luauCtx.typeUsedReqVars : luauCtx.runtimeUsedReqVars).add(n.text);
        }
    }
    for (let i = 0; i < n.namedChildCount; i++) scanLuauRobloxSpecials(n.namedChild(i), luauCtx, activeParams);
}

function markTypeOnlyLuauImports(luauCtx) {
    const { rawEdges, reqBindings, typeUsedReqVars, runtimeUsedReqVars } = luauCtx;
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
}

function collectSubtreeRequireSpecs(node, instancePaths, isBarrelTarget, out) {
    if (!node) return;
    if (node.type === "function_call") {
        const spec = extractRequireSpec(node, instancePaths, isBarrelTarget);
        if (spec) out.set(node, spec);
    }
    for (let i = 0; i < node.namedChildCount; i++)
        collectSubtreeRequireSpecs(node.namedChild(i), instancePaths, isBarrelTarget, out);
}

function parseTypeofExprs(typeofRecords, grammar, luauCtx) {
    const typeofExprs = new Map();
    const MAX_TYPEOF_RECORDS = 256;
    for (let i = 0; i < typeofRecords.length && i < MAX_TYPEOF_RECORDS; i++) {
        const { id, inner } = typeofRecords[i];
        const trimmed = inner?.trim();
        if (!trimmed) continue;
        const subMasked = maskLuauProtectedSpans(trimmed);
        const subNorm = normalizeLuauForParse(
            trimmed,
            subMasked,
            typeofRecords.length < MAX_TYPEOF_RECORDS ? typeofRecords : null,
        );
        const subRoot = parsePlain(grammar, `return ${subNorm}`);
        const expr = !subRoot?.hasError ? (subRoot?.namedChild(0)?.namedChild(0)?.namedChild(0) ?? null) : null;
        if (!expr) continue;
        const requireSpecs = new Map();
        collectSubtreeRequireSpecs(expr, luauCtx.instancePaths, luauCtx.isBarrelTarget, requireSpecs);
        typeofExprs.set(id, { expr, requireSpecs });
    }
    return typeofExprs;
}

export function extractLuau(rel, rawSource, grammar, query, { onTree } = {}) {
    const lines = rawSource.split("\n");
    const nodes = [fileNode(rel, rawSource)],
        [file] = nodes,
        rawEdges = [];
    if (!grammar) return { nodes, rawEdges };
    const masked = maskLuauProtectedSpans(rawSource),
        typeofReqs = extractTypeofRequires(masked.text, masked.saved, masked.re),
        typeofRecords = [],
        failure = {};
    const root = parsePlain(grammar, normalizeLuauForParse(rawSource, masked, typeofRecords), { query, failure });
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
    if (luauCtx.directRequireCallSpecs.size) file.directRequireCallSpecs = [...luauCtx.directRequireCallSpecs];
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
    scanLuauRobloxSpecials(root, luauCtx);
    markTypeOnlyLuauImports(luauCtx);
    const typeofExprs = typeofRecords.length ? parseTypeofExprs(typeofRecords, grammar, luauCtx) : null;
    root._luauMeta = {
        requireSpecs: luauCtx.requireSpecs,
        returnedTable: luauCtx.returnedTable,
        chunkParam: luauCtx.chunkParam,
        reexportIdentStarts: luauCtx.reexportIdentStarts,
        reexportFieldStarts: luauCtx.reexportFieldStarts,
        ...(typeofExprs?.size ? { typeofExprs } : {}),
    };
    const { edge, warning } = readUses(root, "luau", TYPE_LANGUAGES.luau, luauCtx.definitions, new Map());
    delete root._luauMeta;
    rawEdges.push(edge);
    return { nodes, rawEdges, ...(warning ? { warning } : {}) };
}
