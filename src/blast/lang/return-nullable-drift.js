/**
 * Witness-based cross-file non-null -> nullable / wrapper return tightening detector:
 * - Rust: `T` -> `Option<T>` or `Result<T, E>` (including crate `Result<T>`)
 * - TypeScript: `T` -> `T | undefined` / `T | null` (and `Promise<T>` -> `Promise<T | undefined | null>`)
 * - Python: `T` -> `Optional[T]` / `T | None`
 *
 * Flags ONLY concrete cross-file witnesses:
 * 1. Direct or unguarded-local `.field`/`.method()`/`[idx]` dereference (strictly excluding `?.`, Rust
 *    `.unwrap()`/`.expect()`/`.map()`/`?`/`if let`/`match`, Python `if x is not None` / `x or ...`)
 * 2. Direct destructuring/unpacking (`const { a } = fn()`, `let (a, b) = fn()`, `a, b = fn()`)
 * 3. Direct pass into a typed non-nullable parameter, typed non-nullable variable, or non-nullable return
 */
import { field, named } from "../../graph/types/nodes.js";
import { escapeRegExp } from "../../util/spans.js";
import { functionsOf } from "../call-fit.js";
import { lastName, suffixOf } from "../project.js";
import { isNullGuardedInBlock } from "../ts-fit.js";
import { classifyType, langOfPath, returnTypeOf } from "../type-fit.js";

const lineOf = (node) => node.startPosition.row + 1;
const rangeOf = (span) => span.match(/\d+/g).map(Number);

function* within(node, types) {
    if (!node) return;
    if (types.test(node.type)) yield node;
    for (const c of node.namedChildren) yield* within(c, types);
}

const RUST_OPT_RE = /^(?:(?:std|core)::option::)?Option\s*</;
const RUST_RES_RE = /^(?:[A-Za-z_]\w*::)*(?:Result|IoResult|ParseResult)\s*</;
const PY_OPT_RE = /^(?:(?:t|typing|typing_extensions)\.)?Optional\s*\[/;
const PY_UNION_RE = /^(?:(?:t|typing|typing_extensions)\.)?Union\s*\[/;

const RUST_WRAPPER_SAFE_METHODS = new Set([
    "unwrap",
    "unwrap_or",
    "unwrap_or_else",
    "unwrap_or_default",
    "unwrap_unchecked",
    "unwrap_err",
    "expect",
    "expect_err",
    "map",
    "map_or",
    "map_or_else",
    "map_err",
    "and",
    "and_then",
    "or",
    "or_else",
    "filter",
    "ok",
    "ok_or",
    "ok_or_else",
    "err",
    "is_some",
    "is_none",
    "is_ok",
    "is_err",
    "is_some_and",
    "is_none_or",
    "is_ok_and",
    "is_err_and",
    "as_ref",
    "as_mut",
    "as_deref",
    "as_deref_mut",
    "copied",
    "cloned",
    "take",
    "replace",
    "transpose",
    "flatten",
    "inspect",
    "inspect_err",
    "iter",
    "iter_mut",
    "into_iter",
    "clone",
    "eq",
    "ne",
    "cmp",
    "partial_cmp",
    "fmt",
    "hash",
    "default",
    "into",
    "try_into",
    "borrow",
    "borrow_mut",
    "type_id",
    "zip",
    "unzip",
    "insert",
    "get_or_insert",
    "get_or_insert_with",
    "get_or_insert_default",
    "xor",
]);

function unwrapType(node) {
    let cur = node;
    while (cur && /^(?:type_annotation|parenthesized_type|readonly_type|type)$/.test(cur.type)) {
        cur = cur.namedChildren[0] ?? null;
    }
    return cur;
}

function unwrapParens(node) {
    let cur = node;
    while (cur?.type === "parenthesized_expression") cur = cur.namedChildren[0];
    return cur;
}

function flattenTsUnion(node) {
    const cur = unwrapType(node);
    if (!cur) return [];
    return cur.type === "union_type" ? named(cur).flatMap(flattenTsUnion) : [cur];
}

function unwrapTsPromise(node) {
    const cur = unwrapType(node);
    if (cur?.type === "generic_type" && field(cur, "name")?.text === "Promise") {
        const inner = field(cur, "type_arguments")?.namedChildren?.[0];
        if (inner) return { inner, isPromise: true };
    }
    return { inner: cur, isPromise: false };
}

function tsNullFlags(node, root, ctx) {
    const parts = flattenTsUnion(node);
    let hasNull = false;
    let hasUndef = false;
    for (const p of parts) {
        const t = p.text.trim();
        if (t === "null") hasNull = true;
        else if (t === "undefined") hasUndef = true;
    }
    const cls = classifyType(node, "ts", root, new Set(), ctx);
    const isNullable = Boolean(
        hasNull || hasUndef || cls?.nullable || (cls?.kind === "union" && cls.members?.some((m) => m.kind === "void")),
    );
    return { hasNull, hasUndef, isNullable, cls };
}

function pyIsNullableType(node, root, ctx) {
    const cur = unwrapType(node);
    if (!cur) return { isNullable: false, isOpen: true, cls: null };
    const raw = cur.text.replace(/\s+/g, " ").trim();
    const cls = classifyType(cur, "py", root, new Set(), ctx);
    const isOpen = !cls || cls.kind === "open" || raw === "Any" || raw === "object";
    const hasUnionNone = PY_UNION_RE.test(raw) && /(?:^|[,\[\s])None(?=$|[,\s\]])/.test(raw);
    const hasPipeNone = /\|\s*None\b|\bNone\s*\|/.test(raw);
    const isNullable = Boolean(
        PY_OPT_RE.test(raw) || hasUnionNone || hasPipeNone || raw === "None" || cls?.nullable || cls?.kind === "option",
    );
    return { isNullable, isOpen, cls };
}

function classifyRustTightening(oldRet, newRet, beforeRoot, afterRoot, bCtx, aCtx) {
    const oldRaw = oldRet.text.replace(/\s+/g, " ").trim();
    const newRaw = newRet.text.replace(/\s+/g, " ").trim();
    if (!oldRaw || !newRaw || oldRaw === newRaw || oldRaw === "()") return null;
    if (RUST_OPT_RE.test(oldRaw) || RUST_RES_RE.test(oldRaw)) return null;
    const isOpt = RUST_OPT_RE.test(newRaw);
    const isRes = !isOpt && RUST_RES_RE.test(newRaw);
    if (!isOpt && !isRes) return null;
    const oldCls = classifyType(oldRet, "rs", beforeRoot, new Set(), bCtx);
    if (oldCls && (oldCls.kind === "option" || oldCls.kind === "result" || oldCls.kind === "void")) return null;
    return { wrapperKind: isOpt ? "option" : "result", oldRaw, newRaw, lang: "rs", isPromise: false };
}

function classifyTsTightening(oldRet, newRet, beforeRoot, afterRoot, bCtx, aCtx) {
    const oldUn = unwrapTsPromise(oldRet);
    const newUn = unwrapTsPromise(newRet);
    if (!oldUn.inner || !newUn.inner || oldUn.isPromise !== newUn.isPromise) return null;
    const oldInfo = tsNullFlags(oldUn.inner, beforeRoot, bCtx);
    if (!oldInfo.cls || oldInfo.cls.kind === "open" || oldInfo.cls.kind === "void" || oldInfo.isNullable) return null;
    const newInfo = tsNullFlags(newUn.inner, afterRoot, aCtx);
    if (!newInfo.hasNull && !newInfo.hasUndef) return null;
    if (!newInfo.cls || newInfo.cls.kind === "open") return null;
    return {
        wrapperKind: "nullable",
        addedNull: newInfo.hasNull,
        addedUndefined: newInfo.hasUndef,
        isPromise: oldUn.isPromise,
        oldRaw: oldRet.text.replace(/\s+/g, " ").trim(),
        newRaw: newRet.text.replace(/\s+/g, " ").trim(),
        lang: "ts",
    };
}

function classifyPyTightening(oldRet, newRet, beforeRoot, afterRoot, bCtx, aCtx) {
    const oldInfo = pyIsNullableType(oldRet, beforeRoot, bCtx);
    if (oldInfo.isOpen || oldInfo.isNullable || oldInfo.cls?.kind === "void") return null;
    const newInfo = pyIsNullableType(newRet, afterRoot, aCtx);
    if (!newInfo.isNullable) return null;
    const oldRaw = oldRet.text.replace(/\s+/g, " ").trim();
    const newRaw = newRet.text.replace(/\s+/g, " ").trim();
    if (oldRaw === newRaw) return null;
    return { wrapperKind: "nullable", oldRaw, newRaw, lang: "py", isPromise: false };
}

/**
 * Detects exported/callable functions & methods whose return type tightened from non-null `T`
 * to a nullable or wrapper type (`Option<T>` / `Result<T, E>` / `T | undefined` / `T | null` / `Optional[T]` / `T | None`).
 */
export function nullableReturnTightenings(path, beforeRoot, afterRoot, beforeCtx, afterCtx, changed) {
    const lang = langOfPath(path);
    if (!changed?.size || (lang !== "rs" && lang !== "ts" && lang !== "py")) return null;
    const out = new Map();
    for (const [suffix, { old: oldFns, now: nowFns }] of changed) {
        if (oldFns.length !== 1 || nowFns.length !== 1) continue;
        const oldRet = oldFns[0]?.returnType;
        const newRet = nowFns[0]?.returnType;
        if (!oldRet || !newRet) continue;
        let info = null;
        if (lang === "rs") info = classifyRustTightening(oldRet, newRet, beforeRoot, afterRoot, beforeCtx, afterCtx);
        else if (lang === "ts") info = classifyTsTightening(oldRet, newRet, beforeRoot, afterRoot, beforeCtx, afterCtx);
        else if (lang === "py") info = classifyPyTightening(oldRet, newRet, beforeRoot, afterRoot, beforeCtx, afterCtx);
        if (info) out.set(suffix, info);
    }
    return out.size ? out : null;
}

// ---------------------------------------------------------------------------
// Caller-side witness checks (Dereference, Destructuring, Non-Null Param/Flow)
// ---------------------------------------------------------------------------

/** True when Python statement `stmt` guards or reassigns `varName` before later uses in the same block. */
function isPyEarlyGuardOrReassign(stmt, varName) {
    const esc = escapeRegExp(varName);
    const text = stmt.text ?? "";
    if (!text.includes(varName)) return false;
    if (stmt.type === "assert_statement") {
        return new RegExp(`\\b${esc}\\b`).test(text);
    }
    if (stmt.type === "if_statement") {
        const cond = field(stmt, "condition")?.text ?? "";
        const body = field(stmt, "consequence")?.text ?? "";
        const checksNone = new RegExp(`\\b${esc}\\s+is\\s+None\\b|\\bnot\\s+${esc}(?![\\w.])`).test(cond);
        if (checksNone && /\b(?:return|raise|continue|break)\b/.test(body)) return true;
        if (checksNone && new RegExp(`\\b${esc}\\s*=(?!=)`).test(body)) return true;
    }
    if (stmt.type === "expression_statement" && stmt.namedChildren[0]?.type === "assignment") {
        const lhs = field(stmt.namedChildren[0], "left");
        if (lhs?.type === "identifier" && lhs.text === varName) return true;
    }
    return false;
}

/** True when a Python identifier use `useNode` is guarded against `None` by an enclosing condition or `or`/`and`. */
function isPyNullGuarded(varName, declStmt, useNode) {
    const esc = escapeRegExp(varName);
    const testsVar = new RegExp(`\\b${esc}\\b`);
    const p = useNode.parent;
    if (p?.type === "boolean_operator" && /\b(?:or|and)\b/.test(p.text)) return true;
    const block = declStmt?.parent;
    let stmtAnc = useNode;
    for (let at = useNode.parent; at && at.id !== block?.id; at = at.parent) {
        if (at.parent?.id === block?.id) stmtAnc = at;
        if (at.type === "if_statement" && testsVar.test(field(at, "condition")?.text ?? "")) return true;
        if (at.type === "conditional_expression" && testsVar.test(at.namedChildren[1]?.text ?? "")) return true;
        if (at.type === "boolean_operator" && testsVar.test(field(at, "left")?.text ?? "")) return true;
    }
    if (!block || !declStmt) return false;
    const kids = block.namedChildren;
    const declIdx = kids.findIndex((c) => c.id === declStmt.id);
    const useIdx = kids.findIndex((c) => c.id === stmtAnc.id);
    for (let i = declIdx + 1; i < useIdx; i++) {
        if (isPyEarlyGuardOrReassign(kids[i], varName)) return true;
    }
    return false;
}

/** True when a direct dereference `.field`/`.method()`/`[idx]` on `at` is a breaking witness for `info`. */
function isDirectDerefWitness(at, info) {
    const p = at.parent;
    if (!p) return false;
    if (info.lang === "ts") {
        if (p.type === "member_expression" || p.type === "subscript_expression") {
            return field(p, "object")?.id === at.id && !p.children.some((c) => c.type === "optional_chain");
        }
        return false;
    }
    if (info.lang === "rs") {
        if (p.type === "try_expression" || p.type === "let_condition" || p.type === "match_expression") return false;
        if (p.type === "index_expression") return p.namedChildren[0]?.id === at.id;
        if (p.type === "field_expression" && field(p, "value")?.id === at.id) {
            const member = field(p, "field")?.text ?? "";
            return Boolean(member) && !RUST_WRAPPER_SAFE_METHODS.has(member);
        }
        return false;
    }
    if (info.lang === "py") {
        if (p.type === "attribute") return field(p, "object")?.id === at.id;
        if (p.type === "subscript") return field(p, "value")?.id === at.id;
    }
    return false;
}

/** True when `at` is directly destructured or unpacked (`const { a } = fn()`, `let (a, b) = fn()`, `a, b = fn()`). */
function isDestructureWitness(at, info) {
    const p = at.parent;
    if (!p) return false;
    if (info.lang === "ts" && p.type === "variable_declarator" && field(p, "value")?.id === at.id) {
        const pat = field(p, "name");
        return pat?.type === "object_pattern" || pat?.type === "array_pattern";
    }
    if (info.lang === "rs" && p.type === "let_declaration" && field(p, "value")?.id === at.id) {
        const pat = field(p, "pattern");
        if (!pat) return false;
        if (pat.type === "tuple_pattern" || pat.type === "struct_pattern") return true;
        if (pat.type === "tuple_struct_pattern") {
            const tag = field(pat, "type")?.text?.split("::").at(-1) ?? "";
            return tag !== "Some" && tag !== "Ok" && tag !== "Err";
        }
    }
    if (info.lang === "py" && p.type === "assignment" && field(p, "right")?.id === at.id) {
        const lhs = field(p, "left");
        return lhs?.type === "pattern_list" || lhs?.type === "tuple_pattern" || lhs?.type === "list_pattern";
    }
    return false;
}

/** True when a target type AST node strictly rejects the newly tightened nullable/wrapper return `info`. */
function targetRejectsTightened(typeNode, lang, targetRoot, targetPath, before, info) {
    if (!typeNode) return false;
    const tCtx = targetPath ? { project: before, path: targetPath, depth: 0 } : null;
    if (lang === "rs") {
        const raw = typeNode.text.replace(/\s+/g, " ").trim();
        if (!raw || RUST_OPT_RE.test(raw) || RUST_RES_RE.test(raw)) return false;
        const cls = classifyType(typeNode, "rs", targetRoot, new Set(), tCtx);
        if (!cls || cls.kind === "open" || cls.kind === "option" || cls.kind === "result") return false;
        return true;
    }
    if (lang === "ts") {
        const tInfo = tsNullFlags(typeNode, targetRoot, tCtx);
        if (!tInfo.cls || tInfo.cls.kind === "open" || tInfo.isNullable) return false;
        if (info.addedNull && !tInfo.hasNull) return true;
        if (info.addedUndefined && !tInfo.hasUndef) return true;
        return false;
    }
    if (lang === "py") {
        const tInfo = pyIsNullableType(typeNode, targetRoot, tCtx);
        return !tInfo.isOpen && !tInfo.isNullable;
    }
    return false;
}

/** Looks up the target parameter descriptor `{ type, isOptional, value, root, path }` for `outerCall` at `argIdx`. */
function resolveOuterParamInfo(before, file, outerCall, argIdx) {
    const line = lineOf(outerCall);
    const outerCallee = field(outerCall, "function")?.text?.split(/\.|::/).at(-1);
    const { evaluator } = before.linker;
    for (const uses of Object.values(file?.uses ?? {})) {
        for (let i = 0; i < uses.length; i += 3) {
            if (uses[i] !== line || !(uses[i + 1] & 1)) continue;
            const val = evaluator.evaluate(file, uses[i + 2]);
            const target = val?.node;
            if (!target || before.linker.isGuess(val, file) || !before.files.has(target.path)) continue;
            if (!/^(?:function|method)$/.test(target.kind)) continue;
            const [start, end] = rangeOf(target.span);
            const last = target.name.split(".").at(-1);
            if (outerCallee && last !== outerCallee) continue;
            const fn = functionsOf(target.path, before.tree(target.path)).find(
                (one) => one.name === last && one.line >= start && one.line <= end,
            );
            const param = fn?.signature?.places?.[argIdx];
            if (param?.type) return { ...param, root: fn.root, path: target.path };
        }
    }
    return null;
}

/** Looks up a same-file parameter descriptor when `outerCall` calls a local function in `userTree`. */
function resolveLocalParamInfo(user, userTree, outerCall, argIdx) {
    const fnExpr = field(outerCall, "function");
    if (fnExpr?.type !== "identifier") return null;
    const fns = functionsOf(user, userTree).filter((one) => one.name === fnExpr.text);
    if (fns.length !== 1) return null;
    const param = fns[0].signature?.places?.[argIdx];
    return param?.type ? { ...param, root: userTree, path: user } : null;
}

const SPREAD_ARG_RE = /^(?:spread_element|list_splat|dictionary_splat)$/;

/** True when passing `at` directly into an outer call, typed var, or typed return violates non-nullability. */
function isTypedNonNullFlowWitness(at, info, before, file, user, userTree) {
    const p = at.parent;
    if (!p) return false;
    // 1. Direct pass as argument to a typed non-nullable parameter
    if (p.type === "arguments" || p.type === "argument_list") {
        const outerCall = p.parent;
        const allArgs = named(p);
        const idx = allArgs.findIndex((c) => c.id === at.id);
        if (!outerCall || idx < 0) return false;
        if (allArgs.slice(0, idx).some((a) => SPREAD_ARG_RE.test(a.type))) return false;
        const param =
            resolveOuterParamInfo(before, file, outerCall, idx) ??
            resolveLocalParamInfo(user, userTree, outerCall, idx);
        if (!param?.type) return false;
        if (info.lang === "ts" && info.addedUndefined && !info.addedNull && param.isOptional) return false;
        if (info.lang === "py" && param.value?.text?.trim() === "None") return false;
        return targetRejectsTightened(param.type, info.lang, param.root, param.path, before, info);
    }
    // 2. Direct initialization of an explicitly typed non-nullable local variable
    if (
        (p.type === "variable_declarator" && field(p, "value")?.id === at.id) ||
        (p.type === "let_declaration" && field(p, "value")?.id === at.id) ||
        (p.type === "assignment" && field(p, "right")?.id === at.id)
    ) {
        const ann = field(p, "type");
        if (ann) return targetRejectsTightened(ann, info.lang, userTree, user, before, info);
    }
    // 3. Direct return from an enclosing function with an explicit non-nullable return type
    if (p.type === "return_statement" || p.type === "return_expression") {
        let enc = p.parent;
        while (
            enc &&
            !/^(?:function|method|arrow)_(?:declaration|definition|item|expression)$|^method_definition$|^arrow_function$/.test(
                enc.type,
            )
        ) {
            enc = enc.parent;
        }
        const encRet = enc && returnTypeOf(enc, user);
        if (!encRet) return false;
        let checkRet = encRet;
        if (info.lang === "ts") {
            const un = unwrapTsPromise(encRet);
            if (un.isPromise && /\basync\b/.test(enc.text.slice(0, 80))) checkRet = un.inner;
        }
        return targetRejectsTightened(checkRet, info.lang, userTree, user, before, info);
    }
    return false;
}

/** Finds `{ name, stmt }` when `at` directly initializes a simple local variable binding. */
function directAssignedLocal(at, lang) {
    const p = at.parent;
    if (!p) return null;
    if (lang === "ts" && p.type === "variable_declarator" && field(p, "value")?.id === at.id) {
        const nm = field(p, "name");
        return nm?.type === "identifier" ? { name: nm.text, stmt: p.parent } : null;
    }
    if (lang === "rs" && p.type === "let_declaration" && field(p, "value")?.id === at.id) {
        const pat = field(p, "pattern");
        const nm =
            pat?.type === "identifier" ? pat.text : pat?.type === "mut_pattern" ? pat.namedChildren[0]?.text : null;
        return nm && nm !== "_" ? { name: nm, stmt: p } : null;
    }
    if (lang === "py" && p.type === "assignment" && field(p, "right")?.id === at.id) {
        const lhs = field(p, "left");
        return lhs?.type === "identifier" && lhs.text !== "_" ? { name: lhs.text, stmt: p.parent } : null;
    }
    return null;
}

const PATTERN_CONTAINER_RE = /^(?:tuple_pattern|slice_pattern|or_pattern|object_pattern|array_pattern|pattern_list)$/;
const FUNC_BOUNDARY_RE = /^(?:function|method|arrow|closure)_(?:declaration|definition|item|expression)$|^lambda$/;

/** True when a Rust/TS/Python binding pattern introduces `varName`. */
function patternBindsName(pat, varName) {
    if (!pat || !varName) return false;
    if (
        pat.type === "identifier" ||
        pat.type === "shorthand_property_identifier_pattern" ||
        pat.type === "shorthand_field_identifier"
    ) {
        return pat.text === varName;
    }
    if (pat.type === "match_pattern") return patternBindsName(pat.namedChildren[0], varName);
    if (
        pat.type === "mut_pattern" ||
        pat.type === "ref_pattern" ||
        pat.type === "rest_pattern" ||
        pat.type === "list_splat_pattern"
    ) {
        return patternBindsName(pat.namedChildren[0], varName);
    }
    if (pat.type === "pair_pattern") return patternBindsName(field(pat, "value"), varName);
    if (pat.type === "assignment_pattern" || pat.type === "object_assignment_pattern") {
        return patternBindsName(field(pat, "left"), varName);
    }
    if (pat.type === "tuple_struct_pattern") {
        return pat.namedChildren.slice(1).some((c) => patternBindsName(c, varName));
    }
    if (pat.type === "struct_pattern") {
        return pat.namedChildren.some((c) =>
            c.type === "field_pattern"
                ? patternBindsName(field(c, "pattern") ?? c.namedChildren.at(-1), varName)
                : c.type === "shorthand_field_identifier" && c.text === varName,
        );
    }
    if (pat.type === "field_pattern") {
        return patternBindsName(field(pat, "pattern") ?? pat.namedChildren.at(-1), varName);
    }
    if (PATTERN_CONTAINER_RE.test(pat.type)) {
        return pat.namedChildren.some((c) => patternBindsName(c, varName));
    }
    return false;
}

function isRustShadowReassign(stmt, varName) {
    if (stmt?.type !== "expression_statement") return false;
    const expr = stmt.namedChildren[0];
    return (
        expr?.type === "assignment_expression" &&
        field(expr, "left")?.type === "identifier" &&
        field(expr, "left")?.text === varName
    );
}

function checkShadowingStmt(stmt, varName, lang, visit) {
    if (lang === "py" && isPyEarlyGuardOrReassign(stmt, varName)) return "stop";
    if (lang === "rs") {
        if (stmt.type === "let_declaration" && patternBindsName(field(stmt, "pattern"), varName)) {
            return visit(field(stmt, "value")) ? "hit" : "stop";
        }
        if (isRustShadowReassign(stmt, varName)) {
            return visit(field(stmt.namedChildren[0], "right")) ? "hit" : "stop";
        }
    }
    if (lang === "ts" && (stmt.type === "lexical_declaration" || stmt.type === "variable_declaration")) {
        for (const decl of stmt.namedChildren) {
            if (decl.type === "variable_declarator" && patternBindsName(field(decl, "name"), varName)) {
                return visit(field(decl, "value")) ? "hit" : "stop";
            }
        }
    }
    return "continue";
}

function visitScopedBranch(node, varName, lang, visit, visitSeq) {
    if (lang === "rs") {
        if (node.type === "if_expression" || node.type === "while_expression") {
            const cond = field(node, "condition");
            if (cond?.type === "let_condition" && patternBindsName(field(cond, "pattern"), varName)) {
                return Boolean(visit(field(cond, "value")) || visit(field(node, "alternative")));
            }
            return null;
        }
        if (node.type === "match_arm" && patternBindsName(field(node, "pattern"), varName)) return false;
        if (node.type === "for_expression" && patternBindsName(field(node, "pattern"), varName)) {
            return Boolean(visit(field(node, "value")));
        }
        if (node.type === "block") return visitSeq(node.namedChildren, 0, node.namedChildren.length);
        return null;
    }
    if (lang === "ts") {
        if (node.type === "statement_block") return visitSeq(node.namedChildren, 0, node.namedChildren.length);
        if (
            (node.type === "for_in_statement" || node.type === "for_of_statement") &&
            patternBindsName(field(node, "left"), varName)
        ) {
            return Boolean(visit(field(node, "right")));
        }
        if (node.type === "catch_clause" && patternBindsName(field(node, "parameter"), varName)) return false;
        return null;
    }
    if (lang === "py") {
        if (node.type === "block") return visitSeq(node.namedChildren, 0, node.namedChildren.length);
        if (node.type === "for_statement" && patternBindsName(field(node, "left"), varName)) {
            return Boolean(visit(field(node, "right")));
        }
        if (
            node.type === "except_clause" &&
            node.namedChildren.some(
                (c) =>
                    (c.type === "as_pattern" && patternBindsName(field(c, "alias"), varName)) ||
                    (c.type === "identifier" && c.text === varName),
            )
        ) {
            return false;
        }
    }
    return null;
}

/** True when a local variable `varName` is used in an unguarded dereference or non-null flow after `declStmt`. */
function hasUnguardedLocalWitness(local, info, before, file, user, userTree) {
    const block = local.stmt?.parent;
    if (!block) return false;
    const kids = block.namedChildren;
    const startIdx = kids.findIndex((c) => c.id === local.stmt.id);
    if (startIdx < 0) return false;
    const checkId = (id) => {
        if (info.lang === "ts" && isNullGuardedInBlock(local.name, local.stmt, id)) return false;
        if (info.lang === "py" && isPyNullGuarded(local.name, local.stmt, id)) return false;
        if (isDirectDerefWitness(id, info)) return true;
        return isTypedNonNullFlowWitness(id, info, before, file, user, userTree);
    };
    const visitSeq = (seq, from, to) => {
        for (let i = from; i < Math.min(seq.length, to); i++) {
            const state = checkShadowingStmt(seq[i], local.name, info.lang, visit);
            if (state === "hit") return true;
            if (state === "stop") return false;
            if (visit(seq[i])) return true;
        }
        return false;
    };
    const visit = (node) => {
        if (!node) return false;
        if (node.type === "identifier" && node.text === local.name && checkId(node)) return true;
        if (FUNC_BOUNDARY_RE.test(node.type)) return false;
        const scoped = visitScopedBranch(node, local.name, info.lang, visit, visitSeq);
        if (scoped !== null) return scoped;
        for (const c of node.namedChildren) if (visit(c)) return true;
        return false;
    };
    return visitSeq(kids, startIdx + 1, startIdx + 80);
}

/** Checks one cross-file call node `callNode` against return tightening `info`. */
function callMatchesTighteningWitness(callNode, info, before, file, user, userTree) {
    let at = unwrapParens(callNode);
    if (info.isPromise) {
        if (at.parent?.type !== "await_expression") return false;
        at = unwrapParens(at.parent);
    }
    if (isDirectDerefWitness(at, info)) return true;
    if (isDestructureWitness(at, info)) return true;
    if (isTypedNonNullFlowWitness(at, info, before, file, user, userTree)) return true;
    const local = directAssignedLocal(at, info.lang);
    return local ? hasUnguardedLocalWitness(local, info, before, file, user, userTree) : false;
}

/** Checks all cross-file call sites in `userTree` against `tightenings` (`Map<suffix, info>`). */
export function checkNullableReturnUses(before, path, file, user, userTree, tightenings) {
    if (!tightenings?.size || !file || !userTree) return [];
    const { evaluator } = before.linker;
    const callType = user.endsWith(".py") || user.endsWith(".pyi") ? /^call$/ : /^call_expression$/;
    const found = [];
    const seen = new Set();
    for (const uses of Object.values(file.uses ?? {})) {
        for (let i = 0; i < uses.length; i += 3) {
            const [line, flags, term] = [uses[i], uses[i + 1], uses[i + 2]];
            if (!(flags & 1)) continue;
            const val = evaluator.evaluate(file, term);
            const node = val?.node;
            if (!node || node.path !== path || before.linker.isGuess(val, file)) continue;
            const suf = suffixOf(node.id);
            const info = tightenings.get(suf);
            if (!info) continue;
            const fnName = lastName(suf);
            const dedupe = `${line} ${fnName}`;
            if (seen.has(dedupe)) continue;
            for (const call of within(userTree, callType)) {
                if (lineOf(call) !== line) continue;
                const callee = field(call, "function")?.text?.split(/\.|::/).at(-1);
                if (callee !== fnName) continue;
                if (callMatchesTighteningWitness(call, info, before, file, user, userTree)) {
                    seen.add(dedupe);
                    const reason =
                        info.lang === "rs"
                            ? `returns ${info.newRaw}, not ${info.oldRaw}`
                            : `may return ${info.newRaw} now`;
                    found.push({ line, name: fnName, symbol: suf, reason });
                    break;
                }
            }
        }
    }
    return found;
}
