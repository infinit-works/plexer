/**
 * High-precision exported constant/static declared type-shape drift detector (D6):
 * Tracks Rust `pub const`/`pub static`, TS `export const X: T`, Go exported `const`/`var` with explicit type,
 * and Python module-level typed constants `X: T`, including slice/array tuple-element slot propagation
 * into destructuring loops (`for &(name, exts) in DEFAULT_TYPES`, `for (const [a, b] of CONST)`, `for a, b in CONST:`).
 */
import { field } from "../../graph/types/nodes.js";
import { classifyType, fitsCategory, isIncompatibleReturnUse, langOfPath } from "../type-fit.js";

const lineOf = (node) => node.startPosition.row + 1;

function* within(node, types) {
    if (!node) return;
    if (types.test(node.type)) yield node;
    for (const c of node.namedChildren) yield* within(c, types);
}

/** Collects exported Rust `const_item`/`static_item` typed declarations. */
function collectRustTypedConsts(root, out) {
    for (const item of within(root, /^(?:const_item|static_item)$/)) {
        if (!item.namedChildren.some((c) => c.type === "visibility_modifier")) continue;
        const nm = field(item, "name")?.text;
        const tNode = field(item, "type");
        if (nm && tNode) out.set(nm, tNode);
    }
}

/** Collects exported TS `export const X: T` typed declarations. */
function collectTsTypedConsts(root, out) {
    for (const stmt of root.namedChildren) {
        if (stmt.type !== "export_statement") continue;
        const decl = field(stmt, "declaration");
        if (decl?.type !== "lexical_declaration") continue;
        for (const v of decl.namedChildren) {
            const nm = v.type === "variable_declarator" ? field(v, "name")?.text : null;
            const tNode = nm ? field(v, "type") : null;
            if (nm && tNode) out.set(nm, tNode);
        }
    }
}

/** Collects exported Go `const`/`var` explicitly typed declarations. */
function collectGoTypedConsts(root, out) {
    for (const stmt of root.namedChildren) {
        if (stmt.type !== "const_declaration" && stmt.type !== "var_declaration") continue;
        for (const spec of stmt.namedChildren) {
            if (spec.type !== "const_spec" && spec.type !== "var_spec") continue;
            const tNode = field(spec, "type");
            if (!tNode) continue;
            for (const nm of spec.childrenForFieldName("name")) {
                if (/^[A-Z]/.test(nm.text)) out.set(nm.text, tNode);
            }
        }
    }
}

/** Collects top-level Python typed constant assignments `NAME: T = ...`. */
function collectPyTypedConsts(root, out) {
    for (const stmt of root.namedChildren) {
        const asgn = stmt.type === "expression_statement" ? stmt.namedChildren[0] : null;
        if (asgn?.type !== "assignment") continue;
        const lhs = field(asgn, "left");
        const tNode = field(asgn, "type");
        if (lhs?.type === "identifier" && tNode && !/(?:^|\.)TypeAlias$/.test(tNode.text.trim())) {
            out.set(lhs.text, tNode);
        }
    }
}

/** Collects exported/public typed constant declarations `Map<name, typeNode>` across Rust, TS, Go, Python. */
function collectExportedTypedConsts(root, lang) {
    const out = new Map();
    if (!root || !lang) return out;
    if (lang === "rs") collectRustTypedConsts(root, out);
    else if (lang === "ts") collectTsTypedConsts(root, out);
    else if (lang === "go") collectGoTypedConsts(root, out);
    else if (lang === "py") collectPyTypedConsts(root, out);
    return out;
}

/**
 * D6 Detect: finds exported typed constants/statics whose declared type changed incompatibly.
 * Returns `Map<constName, { oldCls, newCls, oldRaw, newRaw }>`.
 */
export function changedExportedConstTypes(beforeRoot, afterRoot, path, beforeCtx, afterCtx, typeCtx) {
    const lang = langOfPath(path);
    const out = new Map();
    if (!beforeRoot || !afterRoot || !lang) return out;
    const oldMap = collectExportedTypedConsts(beforeRoot, lang);
    const newMap = collectExportedTypedConsts(afterRoot, lang);
    for (const [name, newType] of newMap) {
        const oldType = oldMap.get(name);
        if (!oldType || oldType.text.trim() === newType.text.trim()) continue;
        const oldCls = classifyType(oldType, lang, beforeRoot, new Set(), beforeCtx);
        const newCls = classifyType(newType, lang, afterRoot, new Set(), afterCtx);
        if (!oldCls || !newCls || oldCls.kind === "open" || newCls.kind === "open" || oldCls.raw === newCls.raw)
            continue;
        if (fitsCategory(newCls, oldCls, lang, typeCtx)) continue;
        out.set(name, { oldCls, newCls, oldRaw: oldCls.raw, newRaw: newCls.raw });
    }
    return out;
}

/** Unwraps Rust `&pat` / `mut pat` / `ref pat` around a pattern node. */
function unwrapRustPat(pat) {
    let cur = pat;
    while (cur && /^(?:reference_pattern|mut_pattern|ref_pattern)$/.test(cur.type)) cur = cur.namedChildren[0];
    return cur;
}

/** Extracts bound identifier name from a loop pattern node across Rust, TS, Python, Go. */
function boundIdentName(pat, lang) {
    const cur = lang === "rs" ? unwrapRustPat(pat) : pat;
    if (!cur) return null;
    if (cur.type === "identifier" && cur.text !== "_") return cur.text;
    return null;
}

/** Extracts tuple/array element pattern nodes from a destructuring loop pattern, or null. */
function tuplePatElements(pat, lang) {
    const cur = lang === "rs" ? unwrapRustPat(pat) : pat;
    if (!cur) return null;
    if (cur.type === "tuple_pattern" || cur.type === "array_pattern" || cur.type === "pattern_list") {
        return cur.namedChildren;
    }
    return null;
}

/** Checks if `iterExpr` references `constName` directly (including `&CONST`, `CONST.iter()`, `mod::CONST`). */
function iterExprTargetsConst(iterExpr, constName) {
    let cur = iterExpr;
    while (cur && /^(?:parenthesized_expression|reference_expression)$/.test(cur.type)) cur = cur.namedChildren.at(-1);
    if (!cur) return false;
    if (cur.type === "call_expression") {
        const fn = field(cur, "function");
        if (fn?.type === "field_expression" && /^(?:iter|into_iter)$/.test(field(fn, "field")?.text ?? "")) {
            return iterExprTargetsConst(field(fn, "value"), constName);
        }
        return false;
    }
    if (cur.type === "identifier") return cur.text === constName;
    if (
        cur.type === "scoped_identifier" ||
        cur.type === "member_expression" ||
        cur.type === "attribute" ||
        cur.type === "selector_expression"
    ) {
        const leaf = (field(cur, "name") ?? field(cur, "property") ?? field(cur, "attribute") ?? field(cur, "field"))
            ?.text;
        return leaf === constName;
    }
    return false;
}

/** Checks uses of bound loop variable `varName` inside `body` against an incompatible element-type change `{ was, is }`. */
function checkLoopVarUses(body, varName, constName, was, is, lang, userTree, callCtx, found) {
    const info = { was, is, becameNullable: false, incompatible: true };
    for (const id of within(body, /^identifier$/)) {
        if (id.text !== varName) continue;
        if (isIncompatibleReturnUse(id, info, lang, userTree, callCtx)) {
            found.push({
                line: lineOf(id),
                name: constName,
                symbol: constName,
                reason: `element is ${is.raw}, not ${was.raw}`,
            });
            return true;
        }
    }
    return false;
}

/** Checks one loop (`for pat in CONST`) for element/tuple-slot incompatibilities. */
function checkDestructuringLoop(pat, body, constName, change, lang, userTree, callCtx, found) {
    const oldElem = change.oldCls.elem;
    const newElem = change.newCls.elem;
    if (!oldElem || !newElem || !pat || !body) return;
    const tupElems = tuplePatElements(pat, lang);
    if (tupElems && oldElem.isTuple && newElem.isTuple) {
        if (!oldElem.hasRest && !newElem.hasRest && newElem.tupleLen !== oldElem.tupleLen) {
            found.push({
                line: lineOf(pat),
                name: constName,
                symbol: constName,
                reason: `element tuple has ${newElem.tupleLen} fields, not ${oldElem.tupleLen}`,
            });
            return;
        }
        const oldSlots = oldElem.elemTypes ?? [];
        const newSlots = newElem.elemTypes ?? [];
        for (let i = 0; i < Math.min(tupElems.length, oldSlots.length, newSlots.length); i++) {
            const oSlot = oldSlots[i];
            const nSlot = newSlots[i];
            if (!oSlot || !nSlot || oSlot.kind === "open" || nSlot.kind === "open") continue;
            if (fitsCategory(nSlot, oSlot, lang, callCtx)) continue;
            const vName = boundIdentName(tupElems[i], lang);
            if (vName) checkLoopVarUses(body, vName, constName, oSlot, nSlot, lang, userTree, callCtx, found);
        }
        return;
    }
    const single = boundIdentName(pat, lang);
    if (single && !fitsCategory(newElem, oldElem, lang, callCtx)) {
        checkLoopVarUses(body, single, constName, oldElem, newElem, lang, userTree, callCtx, found);
    }
}

/** D6 Check: checks direct uses and destructuring loops over retyped exported constants in `userTree`. */
export function checkExportedConstUses(user, userTree, constChanges, callCtx) {
    const lang = langOfPath(user);
    if (!constChanges?.size || !userTree || !lang) return [];
    const found = [];
    // 1. Destructuring / iteration loops over list/slice constants.
    const loopRe =
        lang === "rs"
            ? /^for_expression$/
            : lang === "ts"
              ? /^for_in_statement$/
              : lang === "py"
                ? /^for_statement$/
                : lang === "go"
                  ? /^for_statement$/
                  : null;
    if (loopRe) {
        for (const loop of within(userTree, loopRe)) {
            let pat = null,
                iter = null,
                body = field(loop, "body");
            if (lang === "rs") {
                pat = field(loop, "pattern");
                iter = field(loop, "value");
            } else if (lang === "ts") {
                if (!loop.children.some((c) => c.type === "of")) continue;
                pat = field(loop, "left");
                iter = field(loop, "right");
            } else if (lang === "py") {
                pat = field(loop, "left");
                iter = field(loop, "right");
            } else if (lang === "go") {
                const rangeClause = loop.namedChildren.find((c) => c.type === "range_clause");
                if (!rangeClause) continue;
                const lhs = field(rangeClause, "left")?.namedChildren ?? [];
                pat = lhs[1] ?? lhs[0];
                iter = field(rangeClause, "right");
            }
            if (!iter || !body) continue;
            for (const [constName, change] of constChanges) {
                if (
                    change.oldCls.kind === "list" &&
                    change.newCls.kind === "list" &&
                    iterExprTargetsConst(iter, constName)
                ) {
                    checkDestructuringLoop(pat, body, constName, change, lang, userTree, callCtx, found);
                }
            }
        }
    }
    // 2. Direct uses of retyped constants (`foo(CONST)`, `let x: T = CONST`, `CONST + 1`, `CONST.prop`).
    for (const id of within(userTree, /^identifier$/)) {
        const change = constChanges.get(id.text);
        if (!change) continue;
        // Skip declaration / import / loop-iterable positions (loops handled above).
        const p = id.parent;
        if (
            !p ||
            /^(?:import_specifier|use_list|scoped_use_list|aliased_import|dotted_name|for_expression|for_in_statement|for_statement|range_clause)$/.test(
                p.type,
            )
        )
            continue;
        let site = id;
        if (
            (p.type === "scoped_identifier" ||
                p.type === "member_expression" ||
                p.type === "attribute" ||
                p.type === "selector_expression") &&
            (field(p, "name")?.id === id.id ||
                field(p, "property")?.id === id.id ||
                field(p, "attribute")?.id === id.id ||
                field(p, "field")?.id === id.id)
        ) {
            site = p;
        }
        const info = { was: change.oldCls, is: change.newCls, becameNullable: false, incompatible: true };
        if (isIncompatibleReturnUse(site, info, lang, userTree, callCtx)) {
            found.push({
                line: lineOf(site),
                name: id.text,
                symbol: id.text,
                reason: `is ${change.newRaw}, not ${change.oldRaw}`,
            });
        }
    }
    return found;
}
