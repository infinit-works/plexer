import { moduleStem } from "../../context/symbol-query.js";
import { contentHash, mintId } from "../../util/id.js";
import { defScope, extractLeadingSummary, KIND } from "../extract/ast.js";
import { Definitions } from "../types/collect.js";
import {
    exprContainsRequire,
    extractAccessChain,
    extractLuauAssignmentVars,
    extractStringLiteral,
    findChunkReturnedFunctionParam,
    findFnReturnTypeNode,
    findReturnedTableName,
    isInitLuau,
    isInsideChunkReturnedFunction,
    isInsideNestedFunction,
    nodeLine,
    tableWrapperArg0,
    unwrapExpr,
    unwrapFunctionDef,
} from "./ast-utils.js";
import { LUAU_PRIMITIVE_TYPES } from "./normalize.js";

function tableSiblingName(fieldNode) {
    const tbl = fieldNode.parent;
    if (tbl?.type !== "table_constructor") return null;
    for (let i = 0; i < tbl.namedChildCount; i++) {
        const f = tbl.namedChild(i),
            k = f?.type === "field" ? f.childForFieldName("name")?.text : null;
        if (k !== "name" && k !== "Name" && k !== "id" && k !== "Id") continue;
        const txt = extractStringLiteral(f.childForFieldName("value"));
        if (txt && /^[A-Za-z_][\w-]*$/.test(txt)) return { prefix: txt, exported: !isInsideNestedFunction(fieldNode) };
    }
    return null;
}

export function enclosingTableContext(fieldNode, isPrimaryTable) {
    const sib = tableSiblingName(fieldNode);
    if (sib) return sib;
    const tbl = fieldNode.parent;
    if (tbl?.type !== "table_constructor") return null;
    let top = tbl;
    for (let d = 0; top && d < 6; d++) {
        const p1 = top.parent,
            p2 = p1?.parent;
        if (p1?.type === "parenthesized_expression" || p1?.type === "cast_expression") {
            top = p1;
            continue;
        }
        if (
            p1?.type === "arguments" &&
            p2?.type === "function_call" &&
            p1.namedChild(0)?.id === top.id &&
            tableWrapperArg0(p2)
        ) {
            top = p2;
            continue;
        }
        break;
    }
    const p1 = top.parent,
        p2 = p1?.parent;
    if (p1?.type === "field") {
        const pk = p1.childForFieldName("name")?.text;
        if (pk && /^[A-Za-z_][\w-]*$/.test(pk)) {
            const outer = enclosingTableContext(p1, isPrimaryTable);
            return {
                prefix: outer?.prefix ? `${outer.prefix}.${pk}` : pk,
                exported: outer ? outer.exported : !isInsideNestedFunction(p1),
            };
        }
    }
    if (p1?.type === "arguments" && p2?.type === "function_call") {
        const firstStr = extractStringLiteral(p1.namedChild(0));
        if (firstStr && /^[A-Za-z_][\w-]*$/.test(firstStr)) return { prefix: firstStr, exported: true };
    }
    if (p1?.type === "expression_list" && p2?.type === "assignment_statement") {
        const idx = p1.namedChildren.findIndex((c) => c.id === top.id);
        const lhsVars = extractLuauAssignmentVars(p2.namedChild(0));
        const chain = extractAccessChain(lhsVars[idx >= 0 ? idx : 0]?.node);
        if (!chain?.length) return null;
        if (chain.length === 1 && isPrimaryTable(chain[0])) return { prefix: null, exported: true };
        return {
            prefix: chain.length > 1 && isPrimaryTable(chain[0]) ? chain.slice(1).join(".") : chain.join("."),
            exported: isPrimaryTable(chain[0]) && !isInsideNestedFunction(p2),
        };
    }
    return null;
}

function isChunkParamUntyped(rootNode) {
    for (let i = rootNode.namedChildCount - 1; i >= 0; i--) {
        const child = rootNode.namedChild(i);
        if (child?.type !== "return_statement") continue;
        const expr = unwrapExpr(child.namedChild(0)?.namedChild(0));
        if (expr?.type === "function_definition") {
            const params =
                expr.childForFieldName("parameters") ?? expr.namedChildren?.find((c) => c.type === "parameters");
            const first = params?.namedChild(0);
            return Boolean(
                first && (first.type === "identifier" || (first.type === "parameter" && first.namedChildCount < 2)),
            );
        }
    }
    return false;
}

function prescanLuauAssignment(n, candidateTables, rootImportedTables, augmentedTables, fnAugmentedTables) {
    const vars = n.namedChild(0),
        exprs = n.namedChild(1);
    if (vars?.type !== "variable_list" || exprs?.type !== "expression_list") return;
    const lhsVars = extractLuauAssignmentVars(vars);
    const count = Math.min(lhsVars.length, exprs.namedChildCount);
    for (let i = 0; i < count; i++) {
        const lhs = lhsVars[i].node,
            rhs = unwrapExpr(exprs.namedChild(i));
        if (!lhs || !rhs) continue;
        if (lhs.type !== "identifier") {
            const lc = extractAccessChain(lhs);
            if (lc?.length >= 2 && candidateTables.has(lc[0])) {
                augmentedTables.add(lc[0]);
                if (unwrapFunctionDef(rhs)) fnAugmentedTables.add(lc[0]);
            }
            continue;
        }
        if (exprContainsRequire(rhs)) {
            candidateTables.add(lhs.text);
            rootImportedTables.add(lhs.text);
            continue;
        }
        const rc = rhs.type === "dot_index_expression" ? extractAccessChain(rhs) : null;
        if (rc?.length >= 2 && candidateTables.has(rc[0])) candidateTables.add(lhs.text);
    }
}

function prescanLuauNode(n, candidateTables, rootImportedTables, augmentedTables, fnAugmentedTables) {
    if (n.type === "assignment_statement" && !isInsideNestedFunction(n)) {
        prescanLuauAssignment(n, candidateTables, rootImportedTables, augmentedTables, fnAugmentedTables);
    } else if (n.type === "function_declaration") {
        const chain = extractAccessChain(n.childForFieldName("name"));
        if (chain?.length >= 2 && candidateTables.has(chain[0])) {
            augmentedTables.add(chain[0]);
            fnAugmentedTables.add(chain[0]);
        }
    }
    for (let i = 0; i < n.namedChildCount; i++)
        prescanLuauNode(n.namedChild(i), candidateTables, rootImportedTables, augmentedTables, fnAugmentedTables);
}

export function buildLuauExtractContext(rel, lines, fileNode, nodes, rawEdges, rootNode) {
    const stem = moduleStem(rel),
        isRootInit = isInitLuau(rel) && rel.split("/").length <= 2;
    const returnedTable = findReturnedTableName(rootNode),
        chunkParam = findChunkReturnedFunctionParam(rootNode);
    let isGetfenvModule = false;
    for (let i = 0; i < rootNode.namedChildCount && !isGetfenvModule; i++) {
        const raw = rootNode.namedChild(i);
        const stmt =
            raw?.type === "variable_declaration"
                ? raw.namedChildren?.find((c) => c.type === "assignment_statement")
                : raw;
        const exprs = stmt?.type === "assignment_statement" ? stmt.namedChild(1) : null;
        for (let j = 0; j < (exprs?.namedChildCount ?? 0); j++) {
            const rhs = unwrapExpr(exprs.namedChild(j));
            if (rhs?.type === "function_call" && unwrapExpr(rhs.childForFieldName("name"))?.text === "getfenv") {
                isGetfenvModule = true;
                break;
            }
        }
    }
    const candidateTables = new Set([returnedTable, chunkParam].filter(Boolean));
    const rootImportedTables = new Set([chunkParam, isRootInit ? returnedTable : null].filter(Boolean));
    const augmentedTables = new Set(),
        fnAugmentedTables = new Set(),
        paramNames = new Set(chunkParam ? [chunkParam] : []);
    prescanLuauNode(rootNode, candidateTables, rootImportedTables, augmentedTables, fnAugmentedTables);
    if (isRootInit || chunkParam) fileNode.barrelTable = returnedTable || chunkParam || stem;
    if (chunkParam && fnAugmentedTables.has(chunkParam) && isChunkParamUntyped(rootNode))
        fileNode.augmentsChunkParam = true;
    const isBarrelTarget = (t) =>
        Boolean(
            t &&
                (t === chunkParam ||
                    (isRootInit && t === returnedTable) ||
                    (augmentedTables.has(t) && rootImportedTables.has(t))),
        );
    const isPrimaryTable = (t) =>
        t === returnedTable || t === chunkParam || t === stem || t === "M" || t === "module" || augmentedTables.has(t);
    if (isRootInit || [...augmentedTables].some(isBarrelTarget)) fileNode.isBarrelContributor = true;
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
        chunkParam,
        isBarrelTarget,
        isPrimaryTable,
        definitions: new Definitions(rel),
        minted: new Set([rel]),
        spanSeen: new Set(),
        defs: [],
        defNameAt: new Set(),
        localValueDecls: new Map(),
        typeExports: Object.create(null),
        instancePaths: new Map(),
        reqBindings: new Map(),
        requireSpecs: new Map(),
        directRequireCallSpecs: new Set(),
        localTables: new Set(),
        metatableIndex: new Map(),
        typeAliases: new Map(),
        fnReturnInfo: new Map(),
        remoteVars: new Map(),
        submodules: Object.create(null), // A module can be called `toString`.
        barrelExports: {},
        instanceExports: {},
        delegateTargets: [],
        rawCalls: [],
        reexportIdentStarts: new Set(),
        reexportFieldStarts: new Set(),
        typeUsedReqVars: new Set(),
        runtimeUsedReqVars: new Set(),
    };
}

function blockReturnsSelfOrMetatable(node, isPrimaryTable) {
    if (!node || node.type === "function_declaration" || node.type === "function_definition") return false;
    if (node.type === "return_statement") {
        const ret = unwrapExpr(node.namedChild(0)?.namedChild(0));
        if (!ret) return false;
        if (ret.type === "identifier" && ret.text === "self") return true;
        if (ret.type === "function_call" && unwrapExpr(ret.childForFieldName("name"))?.text === "setmetatable") {
            const mt = unwrapExpr(ret.childForFieldName("arguments")?.namedChild(1));
            return Boolean(mt?.type === "identifier" && (mt.text === "self" || isPrimaryTable?.(mt.text)));
        }
        return false;
    }
    for (let i = 0; i < node.namedChildCount; i++)
        if (blockReturnsSelfOrMetatable(node.namedChild(i), isPrimaryTable)) return true;
    return false;
}

function inspectFnNodeReturnMetadata(whole, isPrimaryTable) {
    const fnNode =
        whole.type === "function_declaration" || whole.type === "function_definition"
            ? whole
            : whole.type === "field"
              ? unwrapFunctionDef(whole.childForFieldName("value"))
              : whole.type === "assignment_statement"
                ? unwrapFunctionDef(whole.namedChild(1)?.namedChild(0))
                : null;
    if (!fnNode) return null;
    const meta = {},
        retTypeNode = findFnReturnTypeNode(fnNode);
    if (retTypeNode) {
        const txt = retTypeNode.text.trim();
        if (LUAU_PRIMITIVE_TYPES.has(txt)) meta.returnType = txt;
        else if (txt) meta.returnTypeName = txt;
    }
    const block = fnNode.childForFieldName("body") ?? fnNode.namedChildren?.find((c) => c.type === "block");
    if (block && blockReturnsSelfOrMetatable(block, isPrimaryTable)) meta.returnsSelf = true;
    return Object.keys(meta).length ? meta : null;
}

function enclosingBlockRange(node) {
    for (let p = node?.parent; p; p = p.parent) {
        if (p.type === "block" || p.type === "chunk") return { scopeStart: p.startIndex, scopeEnd: p.endIndex };
    }
    return { scopeStart: 0, scopeEnd: Infinity };
}

export function appendLuauDef(luauCtx, name, kind, whole, exported = true, extra = null) {
    const { rel, lines, minted, spanSeen, nodes, defs, isPrimaryTable } = luauCtx;
    if (spanSeen.has(whole.startIndex)) return null;
    spanSeen.add(whole.startIndex);
    const id = mintId(`${rel}#${name}`, minted);
    const startRow = whole.startPosition.row,
        endRow = whole.endPosition.row;
    const sigLine = (lines[startRow] ?? "").trim().replace(/\s*\{?\s*$/, "");
    const rawSlice = lines.slice(startRow, endRow + 1).join("\n");
    const retMeta =
        kind === "function" || kind === "method" ? inspectFnNodeReturnMetadata(whole, isPrimaryTable) : null;
    const nodeObj = {
        id,
        name,
        kind,
        path: rel,
        span: `L${startRow + 1}-L${endRow + 1}`,
        signature: sigLine || null,
        exported,
        body_hash: contentHash(rawSlice),
        summary: extractLeadingSummary(lines, startRow, rawSlice),
        ...(retMeta ?? {}),
    };
    const { scopeStart, scopeEnd } = enclosingBlockRange(whole);
    nodes.push(nodeObj);
    luauCtx.definitions.add(id, whole, extra?.nameNode ?? null);
    defs.push({
        id,
        name,
        kind,
        exported,
        inNestedFn: isInsideNestedFunction(whole),
        isMemberDef: Boolean(extra?.isMemberDef),
        scopeStart,
        scopeEnd,
        startIndex: whole.startIndex,
        endIndex: whole.endIndex,
    });
    return nodeObj;
}

function applyChainNaming(chain, inNestedFn, { fileNode, isBarrelTarget, isPrimaryTable }) {
    if (isBarrelTarget(chain[0])) fileNode.isBarrelContributor = true;
    return isPrimaryTable(chain[0])
        ? { symName: chain.slice(1).join("."), exported: !inNestedFn }
        : { symName: chain.join("."), exported: false };
}

export function extractLuauQueryDefs(luauCtx, root) {
    for (const captures of root.matches ?? []) {
        const cap = Object.fromEntries(captures.map((c) => [c.name, c.node]));
        const defKey = Object.keys(cap).find((k) => k.startsWith("definition."));
        if (!defKey || !cap.name) continue;
        const rawDef = cap[defKey],
            whole = defScope(rawDef),
            inNested = isInsideNestedFunction(whole);
        const origHeader = (luauCtx.lines?.[whole.startPosition.row] || "").trimStart();
        let symName = cap.name.text,
            exported = !inNested,
            symKind = KIND[defKey.slice(11)] ?? "function",
            isMemberDef = false;
        if (/^(?:export\s+)?type\s+function\b/.test(origHeader)) {
            symKind = "type";
            exported = !inNested && origHeader.startsWith("export ");
        } else if (rawDef.type === "field") {
            isMemberDef = true;
            const ctx = enclosingTableContext(rawDef, luauCtx.isPrimaryTable);
            if (!ctx?.prefix && inNested) continue;
            if (ctx?.prefix) {
                symName = `${ctx.prefix}.${symName}`;
                exported = ctx.exported;
            }
        } else if (rawDef.type === "function_declaration" || rawDef.type === "assignment_statement") {
            const chain = extractAccessChain(
                rawDef.type === "function_declaration"
                    ? rawDef.childForFieldName("name")
                    : rawDef.namedChild(0)?.namedChild(0),
            );
            if (chain?.length >= 2) {
                isMemberDef = true;
                ({ symName, exported } = applyChainNaming(chain, inNested, luauCtx));
            } else if (
                rawDef.type === "assignment_statement" ||
                inNested ||
                isInsideChunkReturnedFunction(whole) ||
                rawDef.text.trimStart().startsWith("local ")
            )
                exported = false;
        } else if (rawDef.type === "type_definition") {
            exported = rawDef.text.trimStart().startsWith("export ");
        }
        luauCtx.defNameAt.add(cap.name.startIndex);
        appendLuauDef(luauCtx, symName, symKind, whole, exported, { isMemberDef, nameNode: cap.name });
    }
}

export function scanLuauExtraDefs(n, luauCtx) {
    if (n.type === "assignment_statement" && !luauCtx.spanSeen.has(n.startIndex)) {
        const vars = n.namedChild(0),
            exprs = n.namedChild(1);
        const lhs = vars?.type === "variable_list" ? vars.namedChild(0) : null;
        const fnDef = exprs?.type === "expression_list" ? unwrapFunctionDef(exprs.namedChild(0)) : null;
        const chain = lhs && fnDef ? extractAccessChain(lhs) : null;
        if (chain?.length) {
            const { symName, exported } =
                chain.length >= 2
                    ? applyChainNaming(chain, isInsideNestedFunction(n), luauCtx)
                    : { symName: chain[0], exported: false };
            luauCtx.defNameAt.add(lhs.startIndex);
            appendLuauDef(luauCtx, symName, "function", n, exported, {
                isMemberDef: chain.length >= 2,
                nameNode: lhs.type === "identifier" ? lhs : null,
            });
        }
    }
    for (let i = 0; i < n.namedChildCount; i++) scanLuauExtraDefs(n.namedChild(i), luauCtx);
}

export function exportLuauLocalAlias(luauCtx, fullKey, targetName, siteNode) {
    const { rel, lines, minted, nodes, defs, rawEdges } = luauCtx;
    const moduleDefIds = new Set();
    let matchedTargetDef = null,
        matchedTargetNode = null,
        hasFullKeyNode = false;
    for (const d of defs) {
        if (d.inNestedFn || (d.name !== targetName && d.name !== fullKey)) continue;
        if (fullKey === targetName || d.name === fullKey) d.exported = true;
        moduleDefIds.add(d.id);
        if (d.name === targetName) matchedTargetDef = d;
    }
    const fieldSummary = extractLeadingSummary(lines, siteNode.startPosition.row, siteNode.text);
    for (let j = 1; j < nodes.length; j++) {
        const sym = nodes[j];
        if (!moduleDefIds.has(sym.id)) continue;
        if (sym.name === fullKey) hasFullKeyNode = true;
        if (fullKey === targetName || sym.name === fullKey) sym.exported = true;
        if (!sym.summary && fieldSummary) sym.summary = fieldSummary;
        if (sym.name === targetName) matchedTargetNode = sym;
    }
    if (fullKey === targetName || hasFullKeyNode || !matchedTargetNode) return Boolean(matchedTargetNode);
    const aliasId = mintId(`${rel}#${fullKey}`, minted),
        line = nodeLine(siteNode);
    nodes.push({
        ...matchedTargetNode,
        id: aliasId,
        name: fullKey,
        exported: true,
        aliasOf: matchedTargetNode.id,
        summary: fieldSummary ?? matchedTargetNode.summary,
    });
    defs.push({
        id: aliasId,
        name: fullKey,
        kind: matchedTargetNode.kind,
        exported: true,
        aliasOf: matchedTargetNode.id,
        inNestedFn: false,
        isMemberDef: true,
        scopeStart: matchedTargetDef?.scopeStart ?? 0,
        scopeEnd: matchedTargetDef?.scopeEnd ?? Infinity,
        startIndex: matchedTargetDef?.startIndex ?? siteNode.startIndex,
        endIndex: matchedTargetDef?.endIndex ?? siteNode.endIndex,
    });
    rawEdges.push({
        source: aliasId,
        relation: "calls",
        file: rel,
        name: targetName,
        sameFileOnly: true,
        isAliasCall: true,
        ...(line ? { line } : {}),
    });
    return true;
}
