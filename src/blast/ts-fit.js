/**
 * Sound TypeScript-specific drift detectors:
 * - Null-guard analysis for `becameNullable` locals and `Record<K, V | undefined>` value nullability
 * - Return-type union widening (`A -> A | B`, `Promise<A> -> Promise<A | B>`) losing accessed properties
 * - Contextual arrow parameter types, `Object.entries`/`Object.keys`/`for..in` string keys, and `obj.prop` types
 * - Typed variable / return-property callback assignment (`const cb: CallbackType = sharedCallback`)
 * - Class field implementing a synchronous interface method (`class C implements I { m = asyncFn }`)
 * - `Omit<T, 'k'>` removed keys, generic type-argument arity, and reordered interface method object literals
 */
import { child, field, named } from "../graph/types/nodes.js";
import { escapeRegExp } from "../util/spans.js";
import { resolveCrossFileDecl } from "./project.js";

const nameOf = (node) => node.text.replace(/^["']|["']$/g, "");
const lineOf = (node) => node.startPosition.row + 1;

function* within(node, types) {
    if (!node) return;
    if (types.test(node.type)) yield node;
    for (const c of node.namedChildren) yield* within(c, types);
}

/** Yields descendant nodes matching `types` whose line range contains `line`, pruning non-overlapping subtrees in O(depth). */
function* withinLine(node, line, types) {
    if (!node || node.startPosition.row + 1 > line || node.endPosition.row + 1 < line) return;
    if (types.test(node.type)) yield node;
    for (const c of node.namedChildren) yield* withinLine(c, line, types);
}

/** Finds top-level/exported type alias, interface, or class declarations by name in `root` only. */
function findTypeDeclLocal(root, name) {
    if (!root || !name) return null;
    for (const node of within(root, /^(?:interface|type_alias|class)_declaration$/)) {
        if (field(node, "name")?.text === name) return node;
    }
    return null;
}

/**
 * Finds a TS type/interface/class declaration by `name`, falling back across `ctx.project.files`
 * via `ctx.project.linker` (bounded depth 2). Returns `{ decl, root, ctx }` or null.
 */
function findTypeDeclWithRoot(root, name, ctx = null) {
    const local = findTypeDeclLocal(root, name);
    if (local) return { decl: local, root, ctx };
    const depth = ctx?.depth ?? 0;
    if (!ctx?.project || !ctx.path || depth >= 2) return null;
    const hit = resolveCrossFileDecl(ctx.project, ctx.path, name, { isType: true });
    if (!hit?.root) return null;
    const decl = findTypeDeclLocal(hit.root, hit.name);
    if (!decl) return null;
    return { decl, root: hit.root, ctx: { project: ctx.project, path: hit.path, depth: depth + 1 } };
}

/** Finds top-level/exported type alias or interface declarations by name in `root` (or cross-file via `ctx`). */
function findTypeDecl(root, name, ctx = null) {
    return findTypeDeclWithRoot(root, name, ctx)?.decl ?? null;
}

/** True when `stmt` guards `varName` with an early exit (`if (!x) return/throw`, `if (x == null) return`, `assert(x)`). */
function isEarlyNullGuardStmt(stmt, varName) {
    const esc = escapeRegExp(varName);
    const text = stmt.text;
    if (!text.includes(varName)) return false;
    if (stmt.type === "if_statement") {
        const cond = field(stmt, "condition")?.text ?? "";
        const cons = field(stmt, "consequence")?.text ?? "";
        const testsNull = new RegExp(
            `!\\s*${esc}(?![\\w$.])|\\b${esc}\\s*(?:===?|!==?)\\s*(?:null|undefined)\\b|\\btypeof\\s+${esc}\\b`,
        ).test(cond);
        if (testsNull && /\b(?:return|throw|continue|break)\b/.test(cons)) return true;
        if (testsNull && new RegExp(`\\b${esc}\\s*=(?!=)`).test(cons)) return true;
    }
    if (new RegExp(`\\b${esc}\\s*=(?!=)`).test(text)) return true;
    if (new RegExp(`\\b(?:assert\\w*|invariant|expect)\\s*\\(\\s*${esc}\\b`).test(text)) return true;
    return false;
}

/**
 * True when `useNode` (an identifier for `varName`) is guarded against `null`/`undefined` either by an enclosing
 * condition/optional-chain/short-circuit or by an earlier guard statement in `declStmt`'s block.
 */
export function isNullGuardedInBlock(varName, declStmt, useNode) {
    const esc = escapeRegExp(varName);
    const testsVar = new RegExp(`\\b${esc}\\b`);
    const p = useNode.parent;
    if (p?.type === "member_expression" && p.children.some((c) => c.type === "optional_chain")) return true;
    if (p?.type === "non_null_expression") return true;
    if (p?.type === "binary_expression" && /^(?:&&|\|\||\?\?)$/.test(field(p, "operator")?.text ?? "")) return true;

    // Walk ancestors up to the block containing `declStmt`.
    const block = declStmt?.parent;
    let stmtAncestor = useNode;
    for (let at = useNode.parent; at && at.id !== block?.id; at = at.parent) {
        if (at.parent?.id === block?.id) stmtAncestor = at;
        if (at.type === "if_statement") {
            const cond = field(at, "condition")?.text ?? "";
            if (testsVar.test(cond)) return true;
        }
        if (at.type === "ternary_expression" && testsVar.test(field(at, "condition")?.text ?? "")) return true;
        if (
            at.type === "binary_expression" &&
            field(at, "operator")?.text === "&&" &&
            testsVar.test(field(at, "left")?.text ?? "")
        )
            return true;
    }
    if (!block) return false;
    const kids = block.namedChildren;
    const declIdx = kids.findIndex((c) => c.id === declStmt.id);
    const useIdx = kids.findIndex((c) => c.id === stmtAncestor.id);
    if (declIdx >= 0 && useIdx > declIdx) {
        for (let i = declIdx + 1; i < useIdx; i++) {
            if (isEarlyNullGuardStmt(kids[i], varName)) return true;
        }
    }
    return false;
}

/** True when `node` is an unguarded member access (`x.prop`) or subscript (`x[0]`). */
function isUnguardedPropOrIndex(node) {
    const p = node.parent;
    if (!p) return false;
    if (p.type === "member_expression") {
        return field(p, "object")?.id === node.id && !p.children.some((c) => c.type === "optional_chain");
    }
    if (p.type === "subscript_expression") {
        return field(p, "object")?.id === node.id && !p.children.some((c) => c.type === "optional_chain");
    }
    return false;
}

/** Scans statements after `declStmt` in its block for unguarded property/index access on `varName`. */
export function hasUnguardedNullableUse(varName, declStmt) {
    const block = declStmt?.parent;
    if (!block) return false;
    const kids = block.namedChildren;
    const startIdx = kids.findIndex((c) => c.id === declStmt.id);
    if (startIdx < 0) return false;
    const visit = (node) => {
        if (!node) return false;
        if (node.type === "identifier" && node.text === varName) {
            if (isUnguardedPropOrIndex(node) && !isNullGuardedInBlock(varName, declStmt, node)) return true;
        }
        if (/^(?:function|method|arrow)_/.test(node.type)) return false;
        for (const c of node.namedChildren) if (visit(c)) return true;
        return false;
    };
    for (let i = startIdx + 1; i < Math.min(kids.length, startIdx + 80); i++) {
        if (isEarlyNullGuardStmt(kids[i], varName)) return false;
        if (visit(kids[i])) return true;
    }
    return false;
}

/**
 * Checks callers of a function whose `Record<K, V>` return type changed to `Record<K, V | undefined>`:
 * 1. Destructured bindings without defaults: `const { q } = fn(); q[0]`
 * 2. `Object.entries(fn()).map(([k, v]) => v.length)` / `Object.values(fn()).map((v) => v.length)`
 */
export function isRecordValueNullableBroken(callNode) {
    let at = callNode;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    const p = at.parent;
    if (!p) return false;
    // Case 1: `const { q, limit } = c.req.queries()` -> unguarded `q[0]` / `q.length`
    if (p.type === "variable_declarator" && field(p, "name")?.type === "object_pattern") {
        const declStmt = p.parent;
        for (const item of field(p, "name").namedChildren) {
            if (item.type === "object_assignment_pattern" || item.type === "rest_pattern") continue;
            const varName =
                item.type === "shorthand_property_identifier_pattern"
                    ? item.text
                    : item.type === "pair_pattern" && field(item, "value")?.type === "identifier"
                      ? field(item, "value").text
                      : null;
            if (varName && hasUnguardedNullableUse(varName, declStmt)) return true;
        }
    }
    // Case 2: `Object.entries(fn()).map(([k, v]) => v.length)` or `Object.values(fn()).map((v) => v.length)`
    if (p.type === "arguments" && p.parent?.type === "call_expression") {
        const objFn = field(p.parent, "function")?.text ?? "";
        const isEntries = objFn === "Object.entries";
        const isValues = objFn === "Object.values";
        if (!isEntries && !isValues) return false;
        const chain = p.parent.parent;
        if (
            chain?.type === "member_expression" &&
            /^(?:map|forEach|filter|flatMap|some|every)$/.test(field(chain, "property")?.text ?? "") &&
            chain.parent?.type === "call_expression"
        ) {
            const cb = field(chain.parent, "arguments")?.namedChildren?.[0];
            if (!cb || (cb.type !== "arrow_function" && cb.type !== "function_expression")) return false;
            const firstParam = (field(cb, "parameters") ?? field(cb, "parameter"))?.namedChildren?.[0];
            let valName = null;
            if (isValues) {
                const pat = firstParam?.type === "required_parameter" ? field(firstParam, "pattern") : firstParam;
                if (pat?.type === "identifier") valName = pat.text;
            } else if (isEntries) {
                const pat = firstParam?.type === "required_parameter" ? field(firstParam, "pattern") : firstParam;
                const elem = pat?.type === "array_pattern" ? pat.namedChildren[1] : null;
                if (elem?.type === "identifier") valName = elem.text;
            }
            const body = field(cb, "body");
            if (!valName || !body) return false;
            for (const id of within(body, /^identifier$/)) {
                if (id.text !== valName) continue;
                if (isUnguardedPropOrIndex(id) && !isNullGuardedInBlock(valName, null, id)) return true;
            }
        }
    }
    return false;
}

/** Collects all declared property names of a closed TS interface/object type in `root` (or imported via `ctx`), or null if open/unknown. */
function closedPropsOf(typeNode, root, seen = new Set(), ctx = null) {
    if (!typeNode || seen.has(typeNode)) return null;
    seen.add(typeNode);
    let node = typeNode;
    while (node && /^(?:type_annotation|parenthesized_type|readonly_type)$/.test(node.type))
        node = node.namedChildren[0];
    if (!node) return null;
    if (node.type === "type_identifier" || node.type === "nested_type_identifier") {
        const hit = findTypeDeclWithRoot(root, node.text, ctx);
        if (!hit) return null;
        if (hit.decl.type === "interface_declaration") return closedPropsOf(hit.decl, hit.root, seen, hit.ctx);
        if (hit.decl.type === "type_alias_declaration")
            return closedPropsOf(field(hit.decl, "value"), hit.root, seen, hit.ctx);
        return null;
    }
    if (node.type === "interface_declaration") {
        const props = new Set();
        const ext = child(node, "extends_type_clause");
        if (ext) {
            for (const base of named(ext)) {
                const bp = closedPropsOf(base, root, seen, ctx);
                if (!bp) return null;
                for (const p of bp) props.add(p);
            }
        }
        const bodyProps = closedPropsOf(field(node, "body"), root, seen, ctx);
        if (!bodyProps) return null;
        for (const p of bodyProps) props.add(p);
        return props;
    }
    if (node.type === "object_type" || node.type === "interface_body") {
        const props = new Set();
        for (const m of named(node)) {
            if (m.type === "index_signature") return null;
            if (/^(?:property|method)_signature$/.test(m.type)) {
                const nm = field(m, "name");
                if (nm) props.add(nameOf(nm));
            }
        }
        return props;
    }
    if (node.type === "intersection_type") {
        const props = new Set();
        for (const part of named(node)) {
            const sub = closedPropsOf(part, root, seen, ctx);
            if (!sub) return null;
            for (const p of sub) props.add(p);
        }
        return props;
    }
    return null;
}

/** Unwraps `Promise<T>` to `T`, returning `{ inner, isPromise }`. */
function unwrapPromise(node) {
    let cur = node;
    while (cur?.type === "parenthesized_type" || cur?.type === "type_annotation") cur = cur.namedChildren[0];
    if (cur?.type === "generic_type" && field(cur, "name")?.text === "Promise") {
        const arg = field(cur, "type_arguments")?.namedChildren?.[0];
        if (arg) return { inner: arg, isPromise: true };
    }
    return { inner: cur, isPromise: false };
}

/**
 * Computes properties lost when a TS return type widens from `A` to `A | B` (or `Promise<A>` to `Promise<A | B>`,
 * or returned function `() => Promise<A>` to `() => Promise<A | B>`). Returns `{ lostProps, isPromise, isReturnedFn, raw }` or null.
 */
function unionWideningLoss(beforeRet, afterRet, beforeRoot, afterRoot, beforeCtx = null, afterCtx = null) {
    if (!beforeRet || !afterRet) return null;
    let bNode = beforeRet,
        aNode = afterRet,
        isReturnedFn = false;
    while (bNode?.type === "parenthesized_type") bNode = bNode.namedChildren[0];
    while (aNode?.type === "parenthesized_type") aNode = aNode.namedChildren[0];
    if (bNode?.type === "function_type" && aNode?.type === "function_type") {
        bNode = field(bNode, "return_type");
        aNode = field(aNode, "return_type");
        isReturnedFn = true;
    }
    const bUn = unwrapPromise(bNode),
        aUn = unwrapPromise(aNode);
    if (!bUn.inner || !aUn.inner || bUn.isPromise !== aUn.isPromise) return null;
    if (aUn.inner.type !== "union_type") return null;
    const oldProps = closedPropsOf(bUn.inner, beforeRoot, new Set(), beforeCtx);
    if (!oldProps?.size) return null;
    const memberProps = named(aUn.inner).map((m) => closedPropsOf(m, afterRoot, new Set(), afterCtx));
    if (memberProps.some((m) => !m)) return null;
    const lost = new Set([...oldProps].filter((p) => !memberProps.every((m) => m.has(p))));
    if (!lost.size) return null;
    return { lostProps: lost, isPromise: bUn.isPromise, isReturnedFn, raw: aUn.inner.text.replace(/\s+/g, " ") };
}

/** Checks if `varName` declared at `declStmt` accesses any property in `lostProps` without narrowing. */
function accessesLostProp(varName, declStmt, lostProps) {
    const block = declStmt?.parent;
    if (!block) return null;
    const kids = block.namedChildren;
    const startIdx = kids.findIndex((c) => c.id === declStmt.id);
    if (startIdx < 0) return null;
    const esc = escapeRegExp(varName);
    const isNarrowed = (useNode, prop) => {
        for (let at = useNode.parent; at && at.id !== block.id; at = at.parent) {
            if (at.type === "if_statement" || at.type === "ternary_expression") {
                const cond = field(at, "condition")?.text ?? "";
                if (new RegExp(`["']${escapeRegExp(prop)}["']\\s+in\\s+${esc}\\b`).test(cond)) return true;
                if (new RegExp(`\\b${esc}\\b`).test(cond)) return true;
            }
        }
        return false;
    };
    for (let i = startIdx + 1; i < Math.min(kids.length, startIdx + 80); i++) {
        for (const id of within(kids[i], /^identifier$/)) {
            if (id.text !== varName) continue;
            const p = id.parent;
            if (p?.type === "member_expression" && field(p, "object")?.id === id.id) {
                const prop = field(p, "property")?.text;
                if (prop && lostProps.has(prop) && !isNarrowed(id, prop)) return prop;
            }
        }
    }
    return null;
}

/** Checks return-type union widening (`A -> A | B`, including `Promise` and returned handler function) at `call`. */
export function wrongUnionWideningReturn(before, now, call, ctx = null) {
    const beforeCtx = ctx?.before && ctx?.editedPath ? { project: ctx.before, path: ctx.editedPath, depth: 0 } : null;
    const afterCtx = ctx?.after && ctx?.editedPath ? { project: ctx.after, path: ctx.editedPath, depth: 0 } : null;
    const loss = unionWideningLoss(before.returnType, now.returnType, before.root, now.root, beforeCtx, afterCtx);
    if (!loss) return null;
    const checkResultCall = (resCallNode) => {
        let at = resCallNode;
        while (at.parent?.type === "parenthesized_expression") at = at.parent;
        if (loss.isPromise) {
            if (at.parent?.type !== "await_expression") return null;
            at = at.parent;
            while (at.parent?.type === "parenthesized_expression") at = at.parent;
        }
        const p = at.parent;
        if (p?.type === "member_expression" && field(p, "object")?.id === at.id) {
            const prop = field(p, "property")?.text;
            if (prop && loss.lostProps.has(prop)) return prop;
        }
        if (p?.type === "variable_declarator" && field(p, "name")?.type === "identifier") {
            return accessesLostProp(field(p, "name").text, p.parent, loss.lostProps);
        }
        return null;
    };
    if (!loss.isReturnedFn) {
        const hit = checkResultCall(call.node);
        return hit ? `returns ${loss.raw} (may lack \`${hit}\`)` : null;
    }
    // Higher-order: `const handler = handle(app); const res = await handler(event); res.status`
    const p = call.node.parent;
    if (p?.type !== "variable_declarator" || field(p, "name")?.type !== "identifier") return null;
    const fnVar = field(p, "name").text;
    const declStmt = p.parent;
    const block = declStmt?.parent;
    if (!block) return null;
    const kids = block.namedChildren;
    const startIdx = kids.findIndex((c) => c.id === declStmt.id);
    for (let i = startIdx + 1; i < Math.min(kids.length, startIdx + 80); i++) {
        for (const c of within(kids[i], /^call_expression$/)) {
            if (field(c, "function")?.text !== fnVar) continue;
            const hit = checkResultCall(c);
            if (hit) return `returns ${loss.raw} (may lack \`${hit}\`)`;
        }
    }
    return null;
}

/** Resolves TS contextual arrow param types (`const f: (k: string) => void = (k) => ...`) and `for..in`/`Object.entries` keys. */
export function contextualTsVarType(name, callNode, callerRoot, classifyType) {
    for (let scope = callNode.parent; scope; scope = scope.parent) {
        if (scope.type === "arrow_function" || scope.type === "function_expression") {
            const params = field(scope, "parameters") ?? field(scope, "parameter");
            const list = params?.type === "identifier" ? [params] : named(params);
            const idx = list.findIndex((p) => {
                const nm = p.type === "identifier" ? p.text : field(p, "pattern")?.text;
                return nm === name;
            });
            if (idx >= 0) {
                let at = scope.parent;
                while (at && /^(?:parenthesized_expression|ternary_expression)$/.test(at.type)) at = at.parent;
                if (at?.type === "variable_declarator") {
                    let ann = field(at, "type");
                    if (ann?.type === "type_annotation") ann = ann.namedChildren[0];
                    if (ann?.type === "function_type") {
                        const annParams = named(field(ann, "parameters"));
                        const pType = annParams[idx] && field(annParams[idx], "type");
                        if (pType) return classifyType(pType, "ts", callerRoot);
                    }
                }
            }
        }
        if (scope.type === "for_in_statement") {
            const left = field(scope, "left");
            const right = field(scope, "right");
            const isIn = scope.children.some((c) => c.type === "in");
            if (isIn && left?.text?.replace(/^(?:const|let|var)\s+/, "").trim() === name) {
                return { kind: "string", raw: "string" };
            }
            const rightFn = right?.type === "call_expression" ? field(right, "function")?.text : "";
            if (rightFn === "Object.keys" && left?.text?.replace(/^(?:const|let|var)\s+/, "").trim() === name) {
                return { kind: "string", raw: "string" };
            }
            if (rightFn === "Object.entries") {
                const pat = left?.type === "array_pattern" ? left : child(left, "array_pattern");
                if (pat?.namedChildren?.[0]?.text === name) return { kind: "string", raw: "string" };
            }
        }
    }
    return null;
}

/** Finds the type annotation AST node for local identifier `name` visible at `callNode` in TS. */
function localTsTypeNode(name, callNode) {
    for (let scope = callNode.parent; scope; scope = scope.parent) {
        const params = field(scope, "parameters") ?? field(scope, "parameter");
        if (params) {
            const list = params.type === "identifier" ? [params] : named(params);
            for (const p of list) {
                const pn = p.type === "identifier" ? p.text : field(p, "pattern")?.text;
                if (pn === name) return field(p, "type");
            }
        }
        if (/^(?:statement_block|program)$/.test(scope.type)) {
            for (const stmt of scope.namedChildren) {
                if (stmt.startIndex >= callNode.startIndex) break;
                const inner = stmt.type === "export_statement" ? stmt.namedChildren[0] : stmt;
                if (inner?.type === "lexical_declaration" || inner?.type === "variable_declaration") {
                    for (const d of inner.namedChildren) {
                        if (d.type === "variable_declarator" && field(d, "name")?.text === name) {
                            const t = field(d, "type");
                            if (t) return t;
                        }
                    }
                }
            }
        }
    }
    return null;
}

/** Resolves the property type AST node for `prop` across an interface, object type, or union where all branches agree. */
function propTypeInTsType(typeNode, prop, root, seen = new Set(), ctx = null) {
    if (!typeNode || seen.has(typeNode)) return null;
    seen.add(typeNode);
    let node = typeNode;
    while (node && /^(?:type_annotation|parenthesized_type|readonly_type)$/.test(node.type))
        node = node.namedChildren[0];
    if (!node) return null;
    if (node.type === "type_identifier" || node.type === "nested_type_identifier") {
        const hit = findTypeDeclWithRoot(root, node.text, ctx);
        if (!hit) return null;
        return hit.decl.type === "interface_declaration"
            ? propTypeInTsType(field(hit.decl, "body"), prop, hit.root, seen, hit.ctx)
            : propTypeInTsType(field(hit.decl, "value"), prop, hit.root, seen, hit.ctx);
    }
    if (node.type === "object_type" || node.type === "interface_body") {
        for (const m of named(node)) {
            if (m.type === "property_signature" && nameOf(field(m, "name")) === prop) {
                return { typeNode: field(m, "type"), root, ctx };
            }
        }
        return null;
    }
    if (node.type === "union_type") {
        const found = named(node)
            .map((part) => propTypeInTsType(part, prop, root, seen, ctx))
            .filter(Boolean);
        if (found.length === named(node).length && found.every((t) => t.typeNode?.text === found[0].typeNode?.text))
            return found[0];
        return null;
    }
    return null;
}

/** Resolves TS `obj.prop` argument type when `obj` has a declared type in `callerRoot` (or imported via `ctx`). */
export function tsMemberArgType(arg, callNode, callerRoot, classifyType, ctx = null) {
    if (arg?.type !== "member_expression") return null;
    const obj = field(arg, "object"),
        prop = field(arg, "property")?.text;
    if (obj?.type !== "identifier" || !prop) return null;
    const objType = localTsTypeNode(obj.text, callNode);
    if (!objType) return null;
    const resolveCtx = ctx?.before && ctx?.callerPath ? { project: ctx.before, path: ctx.callerPath, depth: 0 } : null;
    const hit = propTypeInTsType(objType, prop, callerRoot, new Set(), resolveCtx);
    return hit?.typeNode ? classifyType(hit.typeNode, "ts", hit.root, new Set(), hit.ctx) : null;
}

/** Resolves a TS callable type node (`function_type` or single-`call_signature` interface/type alias) in `root` or imported via `ctx`. */
export function resolveCallableTypeNode(typeNode, root, seen = new Set(), ctx = null) {
    if (!typeNode || seen.has(typeNode)) return null;
    seen.add(typeNode);
    let node = typeNode;
    while (node && /^(?:type_annotation|parenthesized_type)$/.test(node.type)) node = node.namedChildren[0];
    if (!node) return null;
    if (node.type === "function_type" || node.type === "call_signature") return { node, root, ctx };
    if (node.type === "type_identifier" || node.type === "nested_type_identifier") {
        const hit = findTypeDeclWithRoot(root, node.text, ctx);
        if (!hit) return null;
        return resolveCallableTypeNode(
            hit.decl.type === "interface_declaration" ? field(hit.decl, "body") : field(hit.decl, "value"),
            hit.root,
            seen,
            hit.ctx,
        );
    }
    if (node.type === "object_type" || node.type === "interface_body") {
        const calls = named(node).filter((m) => m.type === "call_signature");
        return calls.length === 1 ? { node: calls[0], root, ctx } : null;
    }
    return null;
}

/**
 * Checks TS typed variable assignment (`const cb: CallbackType = sharedCallback`) or returned object property
 * (`const cb = sharedCallback; return { cb }`) against `wrongCallbackSignature`.
 */
export function checkTypedVarCallbackAssign(
    callerRoot,
    line,
    name,
    change,
    lang,
    wrongCallbackSignature,
    typeCtx = null,
    callerPath = "",
) {
    if (!callerRoot || lang !== "ts" || change.old.length !== 1 || change.now.length !== 1) return null;
    const resolveCtx = typeCtx?.before && callerPath ? { project: typeCtx.before, path: callerPath, depth: 0 } : null;
    for (const decl of withinLine(callerRoot, line, /^variable_declarator$/)) {
        if (decl.startPosition.row + 1 !== line) continue;
        const val = field(decl, "value");
        if (val?.type !== "identifier" || val.text !== name) continue;
        const ann = field(decl, "type");
        if (ann) {
            const callable = resolveCallableTypeNode(ann, callerRoot, new Set(), resolveCtx);
            if (callable) {
                const reason = wrongCallbackSignature(
                    change.old[0],
                    change.now[0],
                    callable.node,
                    lang,
                    callable.root,
                    callable.ctx ? { ...typeCtx, callerPath: callable.ctx.path } : typeCtx,
                );
                if (reason) return reason;
            }
        }
        // Check `const cb = sharedCallback; return { ..., cb }` against enclosing return type property.
        const localName = field(decl, "name")?.text;
        if (!localName) continue;
        let enc = decl.parent;
        while (enc && !/^(?:function_declaration|arrow_function|function_expression|method_definition)$/.test(enc.type))
            enc = enc.parent;
        const encRet = enc && field(enc, "return_type");
        if (!encRet) continue;
        const propHit = propTypeInTsType(encRet, localName, callerRoot, new Set(), resolveCtx);
        const callable =
            propHit?.typeNode && resolveCallableTypeNode(propHit.typeNode, propHit.root, new Set(), propHit.ctx);
        if (callable) {
            const reason = wrongCallbackSignature(
                change.old[0],
                change.now[0],
                callable.node,
                lang,
                callable.root,
                callable.ctx ? { ...typeCtx, callerPath: callable.ctx.path } : typeCtx,
            );
            if (reason) return reason;
        }
    }
    return null;
}

/**
 * Checks TS `class C implements I { m = asyncFn }` when `asyncFn` newly became `async` and `I.m` declares a
 * non-Promise return type (`TS2416` / `TS2322`).
 */
export function checkClassImplAsyncField(before, user, callerRoot, line, name, change) {
    if (!callerRoot || (!user.endsWith(".ts") && !user.endsWith(".tsx"))) return null;
    if (!change.now.every((f) => f.isAsync) || change.old.every((f) => f.isAsync)) return null;
    for (const cls of withinLine(callerRoot, line, /^class_declaration$/)) {
        if (cls.startPosition.row + 1 > line || cls.endPosition.row + 1 < line) continue;
        const body = field(cls, "body");
        let propName = null;
        for (const mem of named(body)) {
            if (mem.type !== "public_field_definition" || mem.startPosition.row + 1 !== line) continue;
            const val = field(mem, "value");
            if (val?.type === "identifier" && val.text === name) {
                propName = field(mem, "name")?.text;
                break;
            }
        }
        if (!propName) continue;
        const clsNode = before.files
            .get(user)
            ?.nodes.find((n) => n.kind === "class" && n.name === field(cls, "name")?.text);
        if (!clsNode) continue;
        const parents = before.linker.evaluator.parents(clsNode);
        for (const parent of parents) {
            if (parent?.node?.kind !== "interface" || !before.files.has(parent.node.path)) continue;
            const ifaceTree = before.tree(parent.node.path);
            const ifaceDecl = findTypeDecl(ifaceTree, parent.node.name);
            const ifaceBody = ifaceDecl && field(ifaceDecl, "body");
            for (const sig of named(ifaceBody)) {
                if (sig.type !== "method_signature" || nameOf(field(sig, "name")) !== propName) continue;
                const ret = field(sig, "return_type")?.text ?? "";
                if (ret && !/\b(?:Promise|any|unknown|void)\b/.test(ret)) return "has to be awaited";
            }
        }
    }
    return null;
}

/** Extracts keys excluded by `Omit<T, 'k1' | 'k2'>` in a TS type alias `typeName`. */
function omittedKeysInType(root, typeName) {
    const decl = findTypeDecl(root, typeName);
    if (!decl || decl.type !== "type_alias_declaration") return new Set();
    const val = field(decl, "value");
    const omitted = new Set();
    for (const gen of within(val, /^generic_type$/)) {
        if (field(gen, "name")?.text !== "Omit") continue;
        const keyArg = field(gen, "type_arguments")?.namedChildren?.[1];
        if (!keyArg) continue;
        for (const lit of within(keyArg, /^string$/)) {
            const k = nameOf(lit);
            if (k) omitted.add(k);
        }
    }
    return omitted;
}

/** Finds keys newly excluded by `Omit<T, 'k'>` in TS type aliases of `path`. Returns `Map<typeName, Set<key>>`. */
export function newlyOmittedTypeKeys(beforeRoot, afterRoot) {
    const out = new Map();
    if (!beforeRoot || !afterRoot) return out;
    for (const decl of within(afterRoot, /^type_alias_declaration$/)) {
        const name = field(decl, "name")?.text;
        if (!name) continue;
        const afterOmit = omittedKeysInType(afterRoot, name);
        if (!afterOmit.size) continue;
        const beforeOmit = omittedKeysInType(beforeRoot, name);
        const added = new Set([...afterOmit].filter((k) => !beforeOmit.has(k)));
        if (added.size) out.set(name, added);
    }
    return out;
}

/** Computes `{ min, max }` generic type-argument arity for a TS or Rust type declaration, or null. */
export function genericTypeArity(root, typeName, isRust = false) {
    if (!root || !typeName) return null;
    const declRe = isRust
        ? /^(?:struct_item|enum_item|type_item|trait_item)$/
        : /^(?:interface_declaration|type_alias_declaration|class_declaration)$/;
    let decl = null;
    for (const n of within(root, declRe)) {
        if (field(n, "name")?.text === typeName) {
            decl = n;
            break;
        }
    }
    if (!decl) return null;
    const tp = field(decl, "type_parameters");
    if (!tp) return { min: 0, max: 0 };
    let min = 0,
        max = 0;
    for (const p of named(tp)) {
        if (isRust && p.type === "lifetime") continue;
        max++;
        const hasDefault = isRust
            ? p.type === "optional_type_parameter"
            : Boolean(field(p, "value") ?? child(p, "default_type"));
        if (!hasDefault) min++;
    }
    return { min, max };
}

/** Detects TS interface `method_signature` entries whose parameters were swapped/reordered with incompatible types. */
export function reorderedInterfaceMethods(beforeRoot, afterRoot, ifaceName, classifyType, fitsCategory) {
    const bDecl = findTypeDecl(beforeRoot, ifaceName),
        aDecl = findTypeDecl(afterRoot, ifaceName);
    if (!bDecl || !aDecl || bDecl.type !== "interface_declaration" || aDecl.type !== "interface_declaration") return [];
    const readMethods = (decl, root) => {
        const map = new Map();
        for (const m of named(field(decl, "body"))) {
            if (m.type !== "method_signature") continue;
            const name = field(m, "name")?.text;
            const params = named(field(m, "parameters"))
                .filter((p) => p.type === "required_parameter" || p.type === "optional_parameter")
                .map((p) => ({
                    name: field(p, "pattern")?.text ?? "",
                    cls: classifyType(field(p, "type"), "ts", root),
                }));
            if (name && params.length >= 2) map.set(name, params);
        }
        return map;
    };
    const oldM = readMethods(bDecl, beforeRoot),
        newM = readMethods(aDecl, afterRoot);
    const out = [];
    for (const [method, oldP] of oldM) {
        const newP = newM.get(method);
        if (!newP || oldP.length !== newP.length) continue;
        for (let i = 0; i < oldP.length; i++) {
            if (oldP[i].name === newP[i].name) continue;
            const movedFrom = oldP.findIndex((p) => p.name === newP[i].name);
            const oldAtNew = newP.findIndex((p) => p.name === oldP[i].name);
            if (movedFrom < 0 || oldAtNew < 0) continue;
            const wasCls = oldP[i].cls,
                isCls = newP[i].cls;
            if (
                wasCls &&
                isCls &&
                wasCls.kind !== "open" &&
                isCls.kind !== "open" &&
                !fitsCategory(isCls, wasCls, "ts")
            ) {
                out.push({
                    method,
                    index: i,
                    oldName: oldP[i].name,
                    newName: newP[i].name,
                    oldNames: oldP.map((p) => p.name),
                });
                break;
            }
        }
    }
    return out;
}

/** Finds TS object literals typed as `ifaceName` implementing a method whose parameters were reordered. */
export function findReorderedInterfaceLiteralUses(userRoot, ifaceName, lines, reordered) {
    if (!userRoot || !reordered.length || !lines.size) return [];
    const byMethod = new Map(reordered.map((r) => [r.method, r]));
    const hits = [];
    const checkObject = (obj) => {
        if (obj?.type !== "object") return;
        for (const mem of named(obj)) {
            let mName = null,
                fnNode = null;
            if (mem.type === "pair") {
                mName = nameOf(field(mem, "key"));
                const v = field(mem, "value");
                if (v?.type === "arrow_function" || v?.type === "function_expression") fnNode = v;
            } else if (mem.type === "method_definition") {
                mName = nameOf(field(mem, "name"));
                fnNode = mem;
            }
            const info = mName && byMethod.get(mName);
            if (!info || !fnNode) continue;
            const params = named(field(fnNode, "parameters")).map((p) =>
                (p.type === "identifier" ? p.text : (field(p, "pattern")?.text ?? "")).replace(/^_/, ""),
            );
            if (params.length < 2) continue;
            const body = field(fnNode, "body");
            const firstParam = named(field(fnNode, "parameters"))[0];
            const rawFirst = firstParam?.type === "identifier" ? firstParam.text : field(firstParam, "pattern")?.text;
            if (!rawFirst || !body) continue;
            // Parameter 0 must actually be used in the method body.
            const used = [...within(body, /^identifier$/)].some((id) => id.text === rawFirst);
            if (!used) continue;
            hits.push({
                line: lineOf(mem),
                name: mName,
                symbol: `${ifaceName}.${mName}`,
                reason: `takes \`${info.newName}\` where it took \`${info.oldName}\``,
            });
        }
    };
    for (const node of within(userRoot, /^(?:variable_declarator|as_expression|satisfies_expression)$/)) {
        const typeNode = node.type === "variable_declarator" ? field(node, "type") : node.namedChildren.at(-1);
        const base = typeNode?.text?.replace(/^:\s*/, "").replace(/<.*$/, "").trim().split(".").at(-1);
        if (base !== ifaceName || !lines.has(lineOf(typeNode))) continue;
        const obj = node.type === "variable_declarator" ? field(node, "value") : node.namedChildren[0];
        checkObject(obj);
    }
    return hits;
}

/**
 * Finds TS interface/type properties that dropped `| null` or `| undefined` (e.g. `{ current: T | null }` -> `{ current: T }`).
 * Returns `Map<typeName, Map<propName, Set<"null" | "undefined">>>`.
 */
export function narrowedNonNullTsFields(beforeRoot, afterRoot) {
    const readProps = (root) => {
        const out = new Map();
        if (!root) return out;
        for (const decl of within(root, /^(?:interface|type_alias)_declaration$/)) {
            const name = field(decl, "name")?.text;
            const body = decl.type === "interface_declaration" ? field(decl, "body") : field(decl, "value");
            if (!name || (body?.type !== "interface_body" && body?.type !== "object_type")) continue;
            const props = new Map();
            for (const m of named(body)) {
                if (m.type !== "property_signature") continue;
                const prop = nameOf(field(m, "name"));
                const isOpt = m.children.some((c) => c.type === "?");
                const tText = field(m, "type")?.text ?? "";
                const hasNull = /(?:^|[|:(])\s*null(?![\w$])/.test(tText);
                const hasUndef = isOpt || /(?:^|[|:(])\s*undefined(?![\w$])/.test(tText);
                props.set(prop, { hasNull, hasUndef });
            }
            if (props.size) out.set(name, props);
        }
        return out;
    };
    const oldMap = readProps(beforeRoot),
        newMap = readProps(afterRoot),
        res = new Map();
    for (const [typeName, newProps] of newMap) {
        const oldProps = oldMap.get(typeName);
        if (!oldProps) continue;
        for (const [prop, now] of newProps) {
            const prev = oldProps.get(prop);
            if (!prev) continue;
            const dropped = new Set();
            if (prev.hasNull && !now.hasNull) dropped.add("null");
            if (prev.hasUndef && !now.hasUndef) dropped.add("undefined");
            if (dropped.size) {
                if (!res.has(typeName)) res.set(typeName, new Map());
                res.get(typeName).set(prop, dropped);
            }
        }
    }
    return res;
}

/** True when a TS type AST node names (or aliases to) `ownerName` (bounded depth <= 2). */
function tsTypeNodeMentionsOwner(typeNode, ownerName, root, ctx, depth = 0) {
    let cur = typeNode;
    while (cur && /^(?:type_annotation|parenthesized_type|readonly_type)$/.test(cur.type)) cur = cur.namedChildren[0];
    if (!cur) return false;
    if (cur.type === "union_type" || cur.type === "intersection_type")
        return named(cur).some((m) => tsTypeNodeMentionsOwner(m, ownerName, root, ctx, depth));
    if (cur.type === "generic_type") {
        const gName = (field(cur, "name")?.text ?? "").split(".").at(-1);
        if (gName === ownerName) return true;
        if (/^(?:Partial|Required|Readonly|NonNullable)$/.test(gName))
            return tsTypeNodeMentionsOwner(
                field(cur, "type_arguments")?.namedChildren?.[0],
                ownerName,
                root,
                ctx,
                depth,
            );
        if (depth >= 2 || !root) return false;
        const hit = findTypeDeclWithRoot(root, gName, ctx);
        return Boolean(
            hit?.decl.type === "type_alias_declaration" &&
                tsTypeNodeMentionsOwner(field(hit.decl, "value"), ownerName, hit.root, hit.ctx, depth + 1),
        );
    }
    if (cur.type === "type_identifier" || cur.type === "nested_type_identifier") {
        const nm = cur.text.split(".").at(-1);
        if (nm === ownerName) return true;
        if (depth >= 2 || !root) return false;
        const hit = findTypeDeclWithRoot(root, cur.text, ctx);
        return Boolean(
            hit?.decl.type === "type_alias_declaration" &&
                tsTypeNodeMentionsOwner(field(hit.decl, "value"), ownerName, hit.root, hit.ctx, depth + 1),
        );
    }
    return false;
}

/** Finds the initializer value AST node for local identifier `name` declared before `siteNode` in TS. */
function localTsInitNode(name, siteNode) {
    for (let scope = siteNode.parent; scope; scope = scope.parent) {
        if (!/^(?:statement_block|program)$/.test(scope.type)) continue;
        for (const stmt of scope.namedChildren) {
            if (stmt.startIndex >= siteNode.startIndex) break;
            const inner = stmt.type === "export_statement" ? stmt.namedChildren[0] : stmt;
            if (inner?.type !== "lexical_declaration" && inner?.type !== "variable_declaration") continue;
            for (const d of inner.namedChildren) {
                if (d.type === "variable_declarator" && field(d, "name")?.text === name) return field(d, "value");
            }
        }
    }
    return null;
}

/** True when a classified type descriptor `cls` names `ownerName` (directly or in a union). */
const clsMatchesOwner = (cls, ownerName) =>
    Boolean(
        cls &&
            ((cls.kind === "nominal" && cls.name === ownerName) ||
                (cls.kind === "union" && cls.members?.some((m) => m.kind === "nominal" && m.name === ownerName))),
    );

/** True when a TS receiver expression `objNode` provably has type `ownerName` (prevents same-line wrong-receiver FAs). */
function tsReceiverMatchesOwner(objNode, ownerName, siteNode, callerRoot, callCtx = null) {
    if (!ownerName) return true;
    let obj = objNode;
    while (obj && (obj.type === "parenthesized_expression" || obj.type === "non_null_expression"))
        obj = obj.namedChildren[0];
    if (!obj) return false;
    const rCtx =
        callCtx?.before && callCtx?.callerPath ? { project: callCtx.before, path: callCtx.callerPath, depth: 0 } : null;
    if (obj.type === "identifier") {
        const ann = localTsTypeNode(obj.text, siteNode);
        if (ann) return tsTypeNodeMentionsOwner(ann, ownerName, callerRoot, rCtx);
        const init = localTsInitNode(obj.text, siteNode);
        if (init?.type === "as_expression" || init?.type === "satisfies_expression")
            return tsTypeNodeMentionsOwner(init.namedChildren.at(-1), ownerName, callerRoot, rCtx);
        if (init?.type === "call_expression" && clsMatchesOwner(callCtx?.returnTypeOfCall?.(init), ownerName))
            return true;
        return clsMatchesOwner(callCtx?.evalExprType?.(obj, siteNode), ownerName);
    }
    if (obj.type === "this") {
        for (let at = siteNode.parent; at; at = at.parent) {
            if (at.type !== "class_declaration") continue;
            if (field(at, "name")?.text === ownerName) return true;
            const heritage = child(at, "class_heritage");
            return Boolean(
                heritage && new RegExp(`(?<![\\w$])${escapeRegExp(ownerName)}(?![\\w$])`).test(heritage.text),
            );
        }
        return false;
    }
    if (obj.type === "member_expression") return clsMatchesOwner(callCtx?.evalExprType?.(obj, siteNode), ownerName);
    if (obj.type === "call_expression") return clsMatchesOwner(callCtx?.returnTypeOfCall?.(obj), ownerName);
    return false;
}

/** True when TS `callerRoot` assigns `obj.<prop> = null` (or `undefined`) on `line` where `obj` has type `ownerName`. */
export function isTsForbiddenNullAssign(callerRoot, line, propName, droppedSet, ownerName = "", callCtx = null) {
    if (!callerRoot || !line || !propName || !droppedSet?.size) return null;
    for (const asgn of withinLine(callerRoot, line, /^assignment_expression$/)) {
        if (asgn.startPosition.row + 1 !== line) continue;
        const lhs = field(asgn, "left"),
            rhs = field(asgn, "right");
        if (lhs?.type !== "member_expression" || field(lhs, "property")?.text !== propName) continue;
        const rhsText = rhs?.text?.trim();
        if (!rhsText || !droppedSet.has(rhsText)) continue;
        const obj = field(lhs, "object");
        if (!tsReceiverMatchesOwner(obj, ownerName, asgn, callerRoot, callCtx)) continue;
        if (obj?.type === "identifier") {
            const annText = localTsTypeNode(obj.text, asgn)?.text ?? "";
            // Skip if caller explicitly instantiates generic with `| null` / `| undefined` (e.g. `RefObject<X | null>`).
            if (annText && new RegExp(`\\|\\s*${rhsText}\\b`).test(annText)) continue;
        }
        return rhsText;
    }
    return null;
}

/** Extracts normalized literal key (`"open"`, `1`, `true`) from a TS `literal_type` or expression node, or null. */
export function tsLiteralKey(node) {
    let cur = node;
    while (cur && /^(?:type_annotation|parenthesized_type|parenthesized_expression|literal_type)$/.test(cur.type))
        cur = cur.namedChildren[0];
    if (!cur) return null;
    if (cur.type === "string") return JSON.stringify(nameOf(cur));
    if (cur.type === "number" || cur.type === "true" || cur.type === "false") return cur.text.trim();
    return null;
}

/** Collects `Map<propName, { typeNode, isOpt }>` from a TS interface or object type alias in `root`. */
function collectTsPropsMap(root) {
    const out = new Map();
    if (!root) return out;
    for (const decl of within(root, /^(?:interface|type_alias)_declaration$/)) {
        const name = field(decl, "name")?.text;
        const body = decl.type === "interface_declaration" ? field(decl, "body") : field(decl, "value");
        if (!name || (body?.type !== "interface_body" && body?.type !== "object_type")) continue;
        const props = new Map();
        for (const m of named(body)) {
            if (m.type !== "property_signature") continue;
            const prop = nameOf(field(m, "name"));
            const typeNode = field(m, "type");
            if (prop && typeNode) props.set(prop, { typeNode, isOpt: m.children.some((c) => c.type === "?") });
        }
        if (props.size) out.set(name, props);
    }
    return out;
}

/**
 * Finds TS interface/type properties whose type narrowed (e.g. `string | number` -> `string`, `"a" | "b"` -> `"a"`).
 * Returns `Map<typeName, Map<propName, { oldCls, newCls, oldRaw, newRaw }>>`.
 */
export function narrowedTsPropTypes(beforeRoot, afterRoot, beforeCtx, afterCtx, classifyType, fitsCategory) {
    const oldMap = collectTsPropsMap(beforeRoot),
        newMap = collectTsPropsMap(afterRoot),
        out = new Map();
    for (const [typeName, newProps] of newMap) {
        const oldProps = oldMap.get(typeName);
        if (!oldProps) continue;
        for (const [prop, now] of newProps) {
            const prev = oldProps.get(prop);
            if (!prev) continue;
            const oldCls = classifyType(prev.typeNode, "ts", beforeRoot, new Set(), beforeCtx);
            const newCls = classifyType(now.typeNode, "ts", afterRoot, new Set(), afterCtx);
            if (!oldCls || !newCls || oldCls.kind === "open" || newCls.kind === "open") continue;
            if (oldCls.raw === newCls.raw || fitsCategory(oldCls, newCls, "ts")) continue;
            if (!out.has(typeName)) out.set(typeName, new Map());
            out.get(typeName).set(prop, { oldCls, newCls, oldRaw: oldCls.raw, newRaw: newCls.raw });
        }
    }
    return out;
}

/** Finds `obj.<prop> = <rhs>` assignment expression on `line` in `callerRoot` for receiver `ownerName`, returning `{ asgn, rhs }` or null. */
export function tsAssignedExprOnLine(callerRoot, line, propName, ownerName = "", callCtx = null) {
    if (!callerRoot || !line || !propName) return null;
    for (const asgn of withinLine(callerRoot, line, /^assignment_expression$/)) {
        if (asgn.startPosition.row + 1 !== line) continue;
        const lhs = field(asgn, "left"),
            rhs = field(asgn, "right");
        if (
            lhs?.type === "member_expression" &&
            field(lhs, "property")?.text === propName &&
            rhs &&
            tsReceiverMatchesOwner(field(lhs, "object"), ownerName, asgn, callerRoot, callCtx)
        ) {
            return { asgn, rhs };
        }
    }
    return null;
}

/** Collects literal values of a TS type node (`"a"` or `"a" | "b"`), or null if any member is non-literal. */
function tsLiteralSetOf(typeNode) {
    let node = typeNode;
    while (node && /^(?:type_annotation|parenthesized_type|readonly_type)$/.test(node.type))
        node = node.namedChildren[0];
    if (!node) return null;
    const parts = node.type === "union_type" ? named(node) : [node];
    const values = new Set();
    for (const part of parts) {
        const key = tsLiteralKey(part);
        if (!key) return null;
        values.add(key);
    }
    return values.size ? values : null;
}

/** Resolves a union branch to its `{ propName -> Set<literalKey> }` map, or null if not an object/interface. */
function tsBranchLiteralProps(branchNode, root, ctx) {
    let node = branchNode;
    while (node && /^(?:parenthesized_type|readonly_type)$/.test(node.type)) node = node.namedChildren[0];
    if (!node) return null;
    let body = node;
    if (node.type === "type_identifier" || node.type === "nested_type_identifier") {
        const hit = findTypeDeclWithRoot(root, node.text, ctx);
        if (!hit) return null;
        body = hit.decl.type === "interface_declaration" ? field(hit.decl, "body") : field(hit.decl, "value");
    }
    if (body?.type !== "object_type" && body?.type !== "interface_body") return null;
    const litProps = new Map();
    for (const m of named(body)) {
        if (m.type !== "property_signature" || m.children.some((c) => c.type === "?")) continue;
        const prop = nameOf(field(m, "name"));
        const lits = tsLiteralSetOf(field(m, "type"));
        if (prop && lits) litProps.set(prop, lits);
    }
    return litProps;
}

/** Summarizes a TS union type alias as `{ kind: "literalUnion", values }` or `{ kind: "discriminated", tags }`, or null. */
function summarizeTsUnion(typeNode, root, ctx) {
    let node = typeNode;
    while (node && /^(?:parenthesized_type|readonly_type)$/.test(node.type)) node = node.namedChildren[0];
    if (!node) return null;
    const litSet = tsLiteralSetOf(node);
    if (litSet) return { kind: "literalUnion", values: litSet };
    const branches = node.type === "union_type" ? named(node) : [node];
    const branchMaps = branches.map((b) => tsBranchLiteralProps(b, root, ctx));
    if (branchMaps.some((m) => !m || m.size === 0)) return null;
    const tags = new Map();
    for (const prop of branchMaps[0].keys()) {
        if (!branchMaps.every((m) => m.has(prop))) continue;
        const all = new Set();
        for (const m of branchMaps) for (const v of m.get(prop)) all.add(v);
        tags.set(prop, all);
    }
    return tags.size ? { kind: "discriminated", tags } : null;
}

/**
 * Finds removed members of TS literal unions (`"a" | "b"` -> `"a"`) and discriminated object unions
 * (`{ kind: "a" } | { kind: "b" }` -> `{ kind: "a" }`).
 */
export function removedTsUnionTags(beforeRoot, afterRoot, beforeCtx = null, afterCtx = null) {
    const read = (root, ctx) => {
        const map = new Map();
        if (!root) return map;
        for (const decl of within(root, /^type_alias_declaration$/)) {
            const name = field(decl, "name")?.text;
            const val = field(decl, "value");
            const sum = name && val ? summarizeTsUnion(val, root, ctx) : null;
            if (sum) map.set(name, sum);
        }
        return map;
    };
    const oldMap = read(beforeRoot, beforeCtx),
        newMap = read(afterRoot, afterCtx),
        out = new Map();
    for (const [name, now] of newMap) {
        const prev = oldMap.get(name);
        if (!prev || prev.kind !== now.kind) continue;
        if (prev.kind === "literalUnion") {
            const removed = new Set([...prev.values].filter((v) => !now.values.has(v)));
            if (removed.size) out.set(name, { kind: "literalUnion", removedLiterals: removed });
        } else {
            const removedTags = new Map();
            for (const [prop, oldVals] of prev.tags) {
                const newVals = now.tags.get(prop);
                if (!newVals) continue;
                const diff = new Set([...oldVals].filter((v) => !newVals.has(v)));
                if (diff.size) removedTags.set(prop, diff);
            }
            if (removedTags.size) out.set(name, { kind: "discriminated", removedTags });
        }
    }
    return out;
}

/** Finds `e.<prop> === "removed"` or `switch (e.<prop>) { case "removed": }` breaks on `line` for receiver `ownerName`. */
export function findTsTagComparisonBreak(callerRoot, line, propName, removedTagSet, ownerName = "", callCtx = null) {
    if (!callerRoot || !line || !propName || !removedTagSet?.size) return null;
    const isMatchedProp = (n, site) =>
        n?.type === "member_expression" &&
        field(n, "property")?.text === propName &&
        tsReceiverMatchesOwner(field(n, "object"), ownerName, site, callerRoot, callCtx);
    for (const bin of withinLine(callerRoot, line, /^binary_expression$/)) {
        const op = field(bin, "operator")?.text;
        if (!/^(?:===?|!==?)$/.test(op ?? "")) continue;
        const left = field(bin, "left"),
            right = field(bin, "right");
        const other = isMatchedProp(left, bin) ? right : isMatchedProp(right, bin) ? left : null;
        const key = other ? tsLiteralKey(other) : null;
        if (key && removedTagSet.has(key)) return { line: lineOf(other), value: key };
    }
    for (const sw of withinLine(callerRoot, line, /^switch_statement$/)) {
        const val = field(sw, "value");
        if (!val || lineOf(val) !== line) continue;
        const hasProp = [...within(val, /^member_expression$/)].some((m) => isMatchedProp(m, sw));
        if (!hasProp) continue;
        for (const sc of within(field(sw, "body"), /^switch_case$/)) {
            const key = tsLiteralKey(field(sc, "value"));
            if (key && removedTagSet.has(key)) return { line: lineOf(sc), value: key };
        }
    }
    return null;
}

/** Extracts `Map<propName, boolean>` (isReadonly) from one TS interface, type alias, or class declaration. */
function readonlyPropsOfDecl(decl) {
    const props = new Map();
    const isRo = (n) => n.children.some((c) => c.type === "readonly");
    if (decl.type === "class_declaration") {
        for (const m of named(field(decl, "body"))) {
            if (m.type !== "public_field_definition") continue;
            const p = nameOf(field(m, "name"));
            if (p) props.set(p, isRo(m));
        }
        return props;
    }
    let body = decl.type === "interface_declaration" ? field(decl, "body") : field(decl, "value");
    let allRo = false;
    if (body?.type === "generic_type" && field(body, "name")?.text === "Readonly") {
        allRo = true;
        body = field(body, "type_arguments")?.namedChildren?.[0];
    }
    if (body?.type !== "interface_body" && body?.type !== "object_type") return props;
    for (const m of named(body)) {
        if (m.type !== "property_signature") continue;
        const p = nameOf(field(m, "name"));
        if (p) props.set(p, allRo || isRo(m));
    }
    return props;
}

/** Finds TS properties that newly gained `readonly` (`Map<typeName, Set<propName>>`). */
export function newlyReadonlyTsFields(beforeRoot, afterRoot) {
    const read = (root) => {
        const out = new Map();
        if (!root) return out;
        for (const decl of within(root, /^(?:interface|type_alias|class)_declaration$/)) {
            const name = field(decl, "name")?.text;
            const props = name ? readonlyPropsOfDecl(decl) : null;
            if (props?.size) out.set(name, props);
        }
        return out;
    };
    const oldMap = read(beforeRoot),
        newMap = read(afterRoot),
        out = new Map();
    for (const [typeName, newProps] of newMap) {
        const oldProps = oldMap.get(typeName);
        if (!oldProps) continue;
        for (const [prop, isRo] of newProps) {
            if (isRo && oldProps.get(prop) === false) {
                if (!out.has(typeName)) out.set(typeName, new Set());
                out.get(typeName).add(prop);
            }
        }
    }
    return out;
}

/** True when TS `callerRoot` mutates `obj.<prop>` directly (`=`, `+=`, `++`, `--`) on `line` where `obj` has type `ownerName`. */
export function isTsReadonlyMutation(callerRoot, line, propName, ownerName = "", callCtx = null) {
    if (!callerRoot || !line || !propName) return false;
    for (const node of withinLine(callerRoot, line, /^(?:assignment|augmented_assignment|update)_expression$/)) {
        if (node.startPosition.row + 1 !== line) continue;
        const target = node.type === "update_expression" ? field(node, "argument") : field(node, "left");
        if (
            target?.type === "member_expression" &&
            field(target, "property")?.text === propName &&
            tsReceiverMatchesOwner(field(target, "object"), ownerName, node, callerRoot, callCtx)
        )
            return true;
    }
    return false;
}

/** Records exported names from a declaration node (`export const a = ...`, `export interface T {}`). */
function recordTsDeclExport(decl, out) {
    const bucket = /^(?:interface|type_alias)_declaration$/.test(decl.type) ? out.typeOnlyExports : out.valueExports;
    if (decl.type === "lexical_declaration" || decl.type === "variable_declaration") {
        for (const d of decl.namedChildren) {
            const nm = field(d, "name")?.text;
            if (nm) bucket.add(nm);
        }
        return;
    }
    const nm = field(decl, "name")?.text;
    if (nm) bucket.add(nm);
}

/** Records exported names from an `export { a, type b as c }` clause. */
function recordTsClauseExport(clause, stmtTypeOnly, out) {
    for (const spec of named(clause)) {
        if (spec.type !== "export_specifier") continue;
        const exported = (field(spec, "alias") ?? field(spec, "name"))?.text;
        if (!exported) continue;
        const isType = stmtTypeOnly || spec.children.some((c) => c.type === "type");
        (isType ? out.typeOnlyExports : out.valueExports).add(exported);
    }
}

/** Records exported value/type-only names for a single TS `export_statement`. */
function recordTsExportStmt(stmt, out) {
    const stmtTypeOnly = stmt.children.some((c) => c.type === "type");
    const decl = field(stmt, "declaration");
    if (decl) return recordTsDeclExport(decl, out);
    const clause = child(stmt, "export_clause");
    if (clause) return recordTsClauseExport(clause, stmtTypeOnly, out);
    const src = field(stmt, "source");
    if (src && stmt.children.some((c) => c.type === "*")) {
        (stmtTypeOnly ? out.typeOnlyStars : out.valueStars).add(nameOf(src));
    }
}

/** Finds TS exports that changed from runtime value exports to `export type` (`{ names, starSpecifiers }`). */
export function newlyTypeOnlyExports(beforeRoot, afterRoot) {
    const collect = (root) => {
        const out = {
            valueExports: new Set(),
            typeOnlyExports: new Set(),
            valueStars: new Set(),
            typeOnlyStars: new Set(),
        };
        for (const stmt of root?.namedChildren ?? []) {
            if (stmt.type === "export_statement") recordTsExportStmt(stmt, out);
        }
        return out;
    };
    const oldM = collect(beforeRoot),
        newM = collect(afterRoot);
    const names = new Set(
        [...newM.typeOnlyExports].filter((n) => oldM.valueExports.has(n) && !newM.valueExports.has(n)),
    );
    const starSpecifiers = new Set(
        [...newM.typeOnlyStars].filter((s) => oldM.valueStars.has(s) && !newM.valueStars.has(s)),
    );
    return { names, starSpecifiers };
}

const TS_TYPE_ONLY_ANCESTOR_RE =
    /^(?:type_annotation|type_arguments|type_parameters|type_alias_declaration|interface_declaration|import_statement|implements_clause|extends_type_clause|type_query)$/;

/** True when an identifier node is inside a type-only AST context (`type_annotation`, `as T`, `import`, `export type`). */
function isInTsTypeOnlyContext(id) {
    for (let at = id.parent; at; at = at.parent) {
        if (at.type === "as_expression" || at.type === "satisfies_expression") {
            const expr = at.namedChildren[0];
            if (!expr || id.startIndex < expr.startIndex || id.endIndex > expr.endIndex) return true;
            continue;
        }
        if (at.type === "export_statement") return at.children.some((c) => c.type === "type");
        if (at.type === "export_specifier" && at.children.some((c) => c.type === "type")) return true;
        if (TS_TYPE_ONLY_ANCESTOR_RE.test(at.type)) return true;
    }
    return false;
}

/** True when `localName` on `line` in TS `callerRoot` appears in a runtime value position (not purely a type/import). */
export function isTsRuntimeValueSite(callerRoot, line, localName) {
    if (!callerRoot || !line || !localName) return false;
    for (const id of withinLine(callerRoot, line, /^identifier$/)) {
        if (lineOf(id) === line && id.text === localName && !isInTsTypeOnlyContext(id)) return true;
    }
    return false;
}
