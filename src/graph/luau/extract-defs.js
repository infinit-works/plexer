/**
 * Luau symbol definition extraction, prescan, table-return detection, and alias exports.
 */
import { moduleStem } from "../../context/symbol-query.js";
import { contentHash, searchBody, mintId } from "../../util/id.js";
import { KIND, defScope, extractLeadingSummary } from "../extract/ast.js";
import {
    exprContainsRequire,
    extractAccessChain,
    findChunkReturnedFunctionParam,
    findReturnedTableName,
    isInitLuau,
    isInsideChunkReturnedFunction,
    isInsideNestedFunction,
    nodeLine,
    unwrapExpr,
    unwrapFunctionDef,
} from "./ast-utils.js";

const PRIMITIVE_LUAU_TYPES = new Set([
    "any", "unknown", "never", "nil", "boolean", "number", "string", "thread", "buffer", "vector",
]);

function tableSiblingName(fieldNode) {
    const tbl = fieldNode.parent;
    if (!tbl || tbl.type !== "table_constructor")
        return null;
    for (let i = 0; i < tbl.namedChildCount; i++) {
        const f = tbl.namedChild(i);
        if (f?.type !== "field")
            continue;
        const k = f.childForFieldName("name");
        const v = f.childForFieldName("value");
        if ((k?.text === "name" || k?.text === "Name" || k?.text === "id" || k?.text === "Id") && v?.type === "string") {
            const content = v.namedChildren?.find((c) => c.type === "string_content") ?? v.child?.(1);
            const txt = content?.text?.trim() || null;
            if (txt && /^[A-Za-z_][\w-]*$/.test(txt))
                return { prefix: txt, exported: !isInsideNestedFunction(fieldNode) };
        }
    }
    return null;
}

function climbEnclosingTableExpr(tbl) {
    let topTblExpr = tbl;
    for (let d = 0; topTblExpr && d < 6; d++) {
        const p1 = topTblExpr.parent;
        const p2 = p1?.parent;
        if (p1?.type === "parenthesized_expression" || p1?.type === "cast_expression") {
            topTblExpr = p1;
            continue;
        }
        if (p1?.type === "arguments" && p2?.type === "function_call" && p1.namedChild(0)?.id === topTblExpr.id) {
            const chain = extractAccessChain(unwrapExpr(p2.childForFieldName("name")));
            const fnName = chain ? chain.join(".") : null;
            if (fnName === "table.freeze" || fnName === "setmetatable" || fnName === "table.clone") {
                topTblExpr = p2;
                continue;
            }
        }
        break;
    }
    return topTblExpr;
}

function resolveEnclosingAssignmentContext(p1, p2, topTblExpr, isPrimaryTable) {
    const vars = p2.namedChild(0);
    const idx = p1.namedChildren.findIndex((c) => c.id === topTblExpr.id);
    const chain = extractAccessChain(vars?.namedChild(idx >= 0 ? idx : 0));
    if (!chain || chain.length === 0)
        return null;
    if (chain.length === 1 && isPrimaryTable(chain[0]))
        return { prefix: null, exported: true };
    const prefix = chain.length > 1 && isPrimaryTable(chain[0]) ? chain.slice(1).join(".") : chain.join(".");
    return { prefix, exported: !isInsideNestedFunction(p2) };
}

/** Resolve enclosing table prefix and export status for a table `field` definition. */
export function enclosingTableContext(fieldNode, isPrimaryTable) {
    const sib = tableSiblingName(fieldNode);
    if (sib)
        return { prefix: sib.prefix, exported: sib.exported };
    const tbl = fieldNode.parent;
    if (!tbl || tbl.type !== "table_constructor")
        return null;
    const topTblExpr = climbEnclosingTableExpr(tbl);
    const p1 = topTblExpr.parent;
    const p2 = p1?.parent;
    if (p1?.type === "field") {
        const parentKey = p1.childForFieldName("name")?.text;
        if (parentKey && /^[A-Za-z_][\w-]*$/.test(parentKey)) {
            const outer = enclosingTableContext(p1, isPrimaryTable);
            const prefix = outer?.prefix ? `${outer.prefix}.${parentKey}` : parentKey;
            return { prefix, exported: outer ? outer.exported : !isInsideNestedFunction(p1) };
        }
    }
    if (p1?.type === "arguments" && p2?.type === "function_call") {
        const arg0 = unwrapExpr(p1.namedChild(0));
        const content = arg0?.type === "string" ? (arg0.namedChildren?.find((c) => c.type === "string_content") ?? arg0.child?.(1)) : null;
        const firstStr = content?.text?.trim() || null;
        if (firstStr && /^[A-Za-z_][\w-]*$/.test(firstStr))
            return { prefix: firstStr, exported: true };
    }
    if (p1?.type === "expression_list" && p2?.type === "assignment_statement")
        return resolveEnclosingAssignmentContext(p1, p2, topTblExpr, isPrimaryTable);
    return null;
}

function prescanLuauAssignmentPair(lhs, rawRhs, candidateTables, rootImportedTables, augmentedTables) {
    const rhs = unwrapExpr(rawRhs);
    if (!lhs || !rhs)
        return;
    if (lhs.type === "identifier") {
        if (exprContainsRequire(rhs)) {
            candidateTables.add(lhs.text);
            rootImportedTables.add(lhs.text);
            return;
        }
        if (rhs.type === "dot_index_expression") {
            const rChain = extractAccessChain(rhs);
            if (rChain && rChain.length >= 2 && candidateTables.has(rChain[0]))
                candidateTables.add(lhs.text);
        }
        return;
    }
    const lChain = extractAccessChain(lhs);
    if (lChain && lChain.length >= 2 && candidateTables.has(lChain[0]))
        augmentedTables.add(lChain[0]);
}

function prescanLuauAssignment(n, candidateTables, rootImportedTables, augmentedTables) {
    const vars = n.namedChild(0);
    const exprs = n.namedChild(1);
    if (vars?.type !== "variable_list" || exprs?.type !== "expression_list")
        return;
    const count = Math.min(vars.namedChildCount, exprs.namedChildCount);
    for (let i = 0; i < count; i++) {
        prescanLuauAssignmentPair(vars.namedChild(i), exprs.namedChild(i), candidateTables, rootImportedTables, augmentedTables);
    }
}

function prescanLuauNode(n, candidateTables, rootImportedTables, augmentedTables, paramNames) {
    if (n.type === "parameters") {
        for (let i = 0; i < n.namedChildCount; i++) {
            const p = n.namedChild(i);
            if (p?.type === "identifier")
                paramNames.add(p.text);
            else if (p?.type === "parameter") {
                const nameNode = p.childForFieldName("name") ?? p.namedChildren?.find((c) => c.type === "identifier");
                if (nameNode?.text)
                    paramNames.add(nameNode.text);
            }
        }
    }
    else if (n.type === "assignment_statement" && !isInsideNestedFunction(n)) {
        prescanLuauAssignment(n, candidateTables, rootImportedTables, augmentedTables);
    }
    else if (n.type === "function_declaration") {
        const chain = extractAccessChain(n.childForFieldName("name"));
        if (chain && chain.length >= 2 && candidateTables.has(chain[0]))
            augmentedTables.add(chain[0]);
    }
    for (let i = 0; i < n.namedChildCount; i++)
        prescanLuauNode(n.namedChild(i), candidateTables, rootImportedTables, augmentedTables, paramNames);
}

function detectGetfenvModule(rootNode) {
    for (let i = 0; i < rootNode.namedChildCount; i++) {
        const child = rootNode.namedChild(i);
        if (child?.type !== "assignment_statement")
            continue;
        const exprs = child.namedChild(1);
        for (let j = 0; j < (exprs?.namedChildCount ?? 0); j++) {
            const rhs = unwrapExpr(exprs.namedChild(j));
            if (rhs?.type === "function_call") {
                const fn = unwrapExpr(rhs.childForFieldName("name"));
                if (fn?.type === "identifier" && fn.text === "getfenv")
                    return true;
            }
        }
    }
    return false;
}

/** Build the per-file extraction context by prescanning module tables, params, and barrel flags. */
export function buildLuauExtractContext(rel, lines, fileNode, nodes, rawEdges, rootNode) {
    const stem = moduleStem(rel);
    const isRootInit = isInitLuau(rel) && rel.split("/").length <= 2;
    const returnedTable = findReturnedTableName(rootNode);
    const chunkParam = findChunkReturnedFunctionParam(rootNode);
    const isGetfenvModule = detectGetfenvModule(rootNode);
    const candidateTables = new Set([returnedTable, chunkParam].filter(Boolean));
    const rootImportedTables = new Set([chunkParam, isRootInit ? returnedTable : null].filter(Boolean));
    const augmentedTables = new Set();
    const paramNames = new Set();
    prescanLuauNode(rootNode, candidateTables, rootImportedTables, augmentedTables, paramNames);

    if (isRootInit || chunkParam) {
        fileNode.barrelTable = returnedTable || chunkParam || stem;
    }
    const isBarrelTarget = (tname) =>
        Boolean(tname) &&
        (tname === chunkParam ||
            (isRootInit && tname === returnedTable) ||
            (augmentedTables.has(tname) && rootImportedTables.has(tname)));
    const isPrimaryTable = (tname) =>
        tname === returnedTable ||
        tname === chunkParam ||
        tname === stem ||
        tname === "M" ||
        tname === "module" ||
        augmentedTables.has(tname);
    if (isRootInit || [...augmentedTables].some((t) => isBarrelTarget(t))) {
        fileNode.isBarrelContributor = true;
    }
    return {
        rel,
        lines,
        fileNode,
        nodes,
        rawEdges,
        stem,
        isRootInit,
        isGetfenvModule,
        paramNames,
        returnedTable,
        isBarrelTarget,
        isPrimaryTable,
        minted: new Set([rel]),
        spanSeen: new Set(),
        defs: [],
        defNameAt: new Set(),
        instancePaths: new Map(),
        reqBindings: new Map(),
        localTables: new Set(),
        typeAliases: new Map(),
        fnReturnInfo: new Map(),
        remoteVars: new Map(),
        submodules: {},
        barrelExports: {},
        instanceExports: {},
        delegateTargets: [],
        rawCalls: [],
        rawRefs: [],
        sameFileFnNames: new Set(),
        typeUsedReqVars: new Set(),
        runtimeUsedReqVars: new Set(),
    };
}

function findFnReturnTypeNode(fnNode) {
    if (!fnNode || (fnNode.type !== "function_declaration" && fnNode.type !== "function_definition"))
        return null;
    const params = fnNode.childForFieldName("parameters") ?? fnNode.namedChildren?.find((c) => c.type === "parameters");
    const block = fnNode.childForFieldName("body") ?? fnNode.namedChildren?.find((c) => c.type === "block");
    if (!params || !block)
        return null;
    for (let i = 0; i < fnNode.namedChildCount; i++) {
        const ch = fnNode.namedChild(i);
        if (ch.startIndex > params.endIndex && ch.endIndex <= block.startIndex && ch.type !== "block")
            return ch;
    }
    return null;
}

function shallowReturnExprs(node, out = []) {
    if (!node)
        return out;
    if (node.type === "return_statement") {
        const expr = node.namedChild(0)?.namedChild(0);
        if (expr)
            out.push(expr);
        return out;
    }
    if (node.type === "function_declaration" || node.type === "function_definition")
        return out;
    for (let i = 0; i < node.namedChildCount; i++)
        shallowReturnExprs(node.namedChild(i), out);
    return out;
}

function unwrapDefFnNode(whole) {
    if (whole.type === "function_declaration" || whole.type === "function_definition")
        return whole;
    if (whole.type === "field")
        return unwrapFunctionDef(whole.childForFieldName("value"));
    if (whole.type === "assignment_statement")
        return unwrapFunctionDef(whole.namedChild(1)?.namedChild(0));
    return null;
}

function blockReturnsSelfOrMetatable(block, isPrimaryTable) {
    for (const rawRet of shallowReturnExprs(block)) {
        const ret = unwrapExpr(rawRet);
        if (!ret)
            continue;
        if (ret.type === "identifier" && ret.text === "self")
            return true;
        if (ret.type !== "function_call")
            continue;
        const callee = unwrapExpr(ret.childForFieldName("name"));
        if (callee?.type !== "identifier" || callee.text !== "setmetatable")
            continue;
        const mt = unwrapExpr(ret.childForFieldName("arguments")?.namedChild(1));
        if (mt?.type === "identifier" && (mt.text === "self" || isPrimaryTable?.(mt.text)))
            return true;
    }
    return false;
}

function inspectFnNodeReturnMetadata(whole, isPrimaryTable) {
    const fnNode = unwrapDefFnNode(whole);
    if (!fnNode)
        return null;
    const meta = {};
    const retTypeNode = findFnReturnTypeNode(fnNode);
    if (retTypeNode) {
        const txt = retTypeNode.text.trim();
        if (PRIMITIVE_LUAU_TYPES.has(txt))
            meta.returnType = txt;
        else if (txt)
            meta.returnTypeName = txt;
    }
    const block = fnNode.childForFieldName("body") ?? fnNode.namedChildren?.find((c) => c.type === "block");
    if (block && blockReturnsSelfOrMetatable(block, isPrimaryTable))
        meta.returnsSelf = true;
    return Object.keys(meta).length > 0 ? meta : null;
}

/** Create and register a Luau symbol node + enclosing-def span entry. */
export function appendLuauDef(luauCtx, name, kind, whole, exported = true) {
    const { rel, lines, minted, spanSeen, nodes, defs, isPrimaryTable } = luauCtx;
    if (spanSeen.has(whole.startIndex))
        return null;
    spanSeen.add(whole.startIndex);
    const id = mintId(`${rel}#${name}`, minted);
    const startRow = whole.startPosition.row, endRow = whole.endPosition.row;
    const sigLine = (lines[startRow] ?? "").trim().replace(/\s*\{?\s*$/, "");
    const rawSlice = lines.slice(startRow, endRow + 1).join("\n");
    const retMeta = (kind === "function" || kind === "method") ? inspectFnNodeReturnMetadata(whole, isPrimaryTable) : null;
    const nodeObj = {
        id,
        name,
        kind,
        path: rel,
        span: `L${startRow + 1}-L${endRow + 1}`,
        signature: sigLine || null,
        exported,
        origin: "generic",
        body_hash: contentHash(rawSlice),
        body_text: searchBody(rawSlice),
        summary_state: "pending",
        summary: extractLeadingSummary(lines, startRow, rawSlice),
        crux: null,
        ...(retMeta ?? {}),
    };
    nodes.push(nodeObj);
    defs.push({
        id,
        name,
        kind,
        exported,
        inNestedFn: isInsideNestedFunction(whole),
        startIndex: whole.startIndex,
        endIndex: whole.endIndex,
    });
    return nodeObj;
}

function applyLuauChainMemberNaming(chain, inNestedFn, fileNode, isBarrelTarget, isPrimaryTable) {
    if (isBarrelTarget(chain[0]))
        fileNode.isBarrelContributor = true;
    if (isPrimaryTable(chain[0])) {
        return { symName: chain.slice(1).join("."), exported: !inNestedFn };
    }
    return { symName: chain.join("."), exported: false };
}

function resolveLuauMatchedDefMetadata(luauCtx, rawDefNode, defKey, capName, whole) {
    const { fileNode, isBarrelTarget, isPrimaryTable } = luauCtx;
    const inNestedFn = isInsideNestedFunction(whole);
    const inChunkFn = isInsideChunkReturnedFunction(whole);
    let symName = capName.text;
    let exported = !inNestedFn;
    let symKind = KIND[defKey.slice("definition.".length)] ?? "function";
    const origHeader = (luauCtx.lines?.[whole.startPosition.row] || "").trimStart();

    if (/^(?:export\s+)?type\s+function\b/.test(origHeader)) {
        symKind = "type";
        exported = !inNestedFn && origHeader.startsWith("export ");
    }
    else if (rawDefNode.type === "field") {
        const ctx = enclosingTableContext(rawDefNode, isPrimaryTable);
        if (!ctx?.prefix && inNestedFn) return null;
        if (ctx?.prefix) {
            symName = `${ctx.prefix}.${symName}`;
            exported = ctx.exported;
        }
    }
    else if (rawDefNode.type === "function_declaration") {
        const chain = extractAccessChain(rawDefNode.childForFieldName("name"));
        if (chain && chain.length >= 2) {
            ({ symName, exported } = applyLuauChainMemberNaming(chain, inNestedFn, fileNode, isBarrelTarget, isPrimaryTable));
        }
        else if (inNestedFn || inChunkFn || rawDefNode.text.trimStart().startsWith("local ")) {
            exported = false;
        }
    }
    else if (rawDefNode.type === "assignment_statement") {
        const chain = extractAccessChain(rawDefNode.namedChild(0)?.namedChild(0));
        if (chain && chain.length >= 2) {
            ({ symName, exported } = applyLuauChainMemberNaming(chain, inNestedFn, fileNode, isBarrelTarget, isPrimaryTable));
        }
        else {
            exported = false;
        }
    }
    else if (rawDefNode.type === "type_definition") {
        exported = rawDefNode.text.trimStart().startsWith("export ");
    }
    return { symName, symKind, exported };
}

/** Run `luau.scm` tree-sitter query matches to extract functions, methods, and types. */
export function extractLuauQueryDefs(luauCtx, entry, rootNode) {
    if (!entry.query)
        return;
    for (const m of entry.query.matches(rootNode)) {
        const cap = {};
        for (const c of m.captures)
            cap[c.name] = c.node;
        const defKey = Object.keys(cap).find((k) => k.startsWith("definition."));
        if (!defKey || !cap.name)
            continue;
        const rawDefNode = cap[defKey];
        const whole = defScope(rawDefNode);
        const meta = resolveLuauMatchedDefMetadata(luauCtx, rawDefNode, defKey, cap.name, whole);
        if (!meta)
            continue;
        luauCtx.defNameAt.add(cap.name.startIndex);
        appendLuauDef(luauCtx, meta.symName, meta.symKind, whole, meta.exported);
    }
}

function extractLuauWrappedFnDef(n, luauCtx) {
    const { spanSeen, fileNode, isBarrelTarget, isPrimaryTable, defNameAt } = luauCtx;
    if (spanSeen.has(n.startIndex))
        return;
    const vars = n.namedChild(0);
    const exprs = n.namedChild(1);
    if (vars?.type !== "variable_list" || exprs?.type !== "expression_list")
        return;
    const lhs = vars.namedChild(0);
    const fnDef = unwrapFunctionDef(exprs.namedChild(0));
    if (!lhs || !fnDef)
        return;
    const chain = extractAccessChain(lhs);
    if (!chain || chain.length < 1)
        return;
    let symName = chain[0];
    let exported = false;
    if (chain.length >= 2) {
        if (isBarrelTarget(chain[0]))
            fileNode.isBarrelContributor = true;
        if (isPrimaryTable(chain[0])) {
            symName = chain.slice(1).join(".");
            exported = !isInsideNestedFunction(n);
        }
        else {
            symName = chain.join(".");
        }
    }
    defNameAt.add(lhs.startIndex);
    appendLuauDef(luauCtx, symName, "function", n, exported);
}

/** Extract definitions wrapped in higher-order helpers (`debounce`, `memoize`, etc.). */
export function scanLuauExtraDefs(n, luauCtx) {
    if (n.type === "assignment_statement")
        extractLuauWrappedFnDef(n, luauCtx);
    for (let i = 0; i < n.namedChildCount; i++)
        scanLuauExtraDefs(n.namedChild(i), luauCtx);
}

function collectExportedAliasDefs(defs, fullKey, targetName) {
    const moduleDefIds = new Set();
    let matchedTargetDef = null;
    for (const d of defs) {
        if (d.inNestedFn || (d.name !== targetName && d.name !== fullKey))
            continue;
        if (fullKey === targetName || d.name === fullKey)
            d.exported = true;
        moduleDefIds.add(d.id);
        if (d.name === targetName)
            matchedTargetDef = d;
    }
    return { moduleDefIds, matchedTargetDef };
}

function updateNodesForLuauAlias(nodes, moduleDefIds, fullKey, targetName, fieldSummary) {
    let matchedTargetNode = null;
    let hasFullKeyNode = false;
    for (let j = 1; j < nodes.length; j++) {
        const symNode = nodes[j];
        if (symNode.name === fullKey && moduleDefIds.has(symNode.id))
            hasFullKeyNode = true;
        if (!moduleDefIds.has(symNode.id))
            continue;
        if (fullKey === targetName || symNode.name === fullKey)
            symNode.exported = true;
        if (!symNode.summary && fieldSummary)
            symNode.summary = fieldSummary;
        if (symNode.name === targetName)
            matchedTargetNode = symNode;
    }
    return { matchedTargetNode, hasFullKeyNode };
}

function appendSyntheticLuauAlias(luauCtx, fullKey, targetName, siteNode, fieldSummary, matchedTargetNode, matchedTargetDef) {
    const { rel, minted, nodes, defs, rawEdges } = luauCtx;
    const aliasId = mintId(`${rel}#${fullKey}`, minted);
    const line = nodeLine(siteNode);
    nodes.push({
        ...matchedTargetNode, id: aliasId, name: fullKey, exported: true,
        aliasOf: matchedTargetNode.id, summary: fieldSummary ?? matchedTargetNode.summary,
    });
    defs.push({
        id: aliasId, name: fullKey, kind: matchedTargetNode.kind, exported: true,
        aliasOf: matchedTargetNode.id, inNestedFn: false,
        startIndex: matchedTargetDef?.startIndex ?? siteNode.startIndex,
        endIndex: matchedTargetDef?.endIndex ?? siteNode.endIndex,
    });
    rawEdges.push({
        source: aliasId,
        relation: "calls",
        file: rel,
        name: targetName,
        sameFileOnly: true,
        ...(line ? { line, sites: [line] } : {}),
    });
}

/** Mark local function alias exported on module table and emit synthetic wrapper if renamed. */
export function exportLuauLocalAlias(luauCtx, fullKey, targetName, siteNode) {
    const { lines, nodes, defs } = luauCtx;
    const { moduleDefIds, matchedTargetDef } = collectExportedAliasDefs(defs, fullKey, targetName);
    const fieldSummary = extractLeadingSummary(lines, siteNode.startPosition.row, siteNode.text);
    const { matchedTargetNode, hasFullKeyNode } = updateNodesForLuauAlias(nodes, moduleDefIds, fullKey, targetName, fieldSummary);
    if (fullKey !== targetName && !hasFullKeyNode && matchedTargetNode)
        appendSyntheticLuauAlias(luauCtx, fullKey, targetName, siteNode, fieldSummary, matchedTargetNode, matchedTargetDef);
}
