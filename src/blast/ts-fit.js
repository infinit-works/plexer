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
/** Finds top-level/exported type alias or interface declarations by name in `root`. */
function findTypeDecl(root, name) {
    if (!root || !name) return null;
    for (const node of within(root, /^(?:interface|type_alias|class)_declaration$/)) {
        if (field(node, "name")?.text === name) return node;
    }
    return null;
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

/** Collects all declared property names of a closed TS interface/object type in `root`, or null if open/unknown. */
function closedPropsOf(typeNode, root, seen = new Set()) {
    if (!typeNode || seen.has(typeNode)) return null;
    seen.add(typeNode);
    let node = typeNode;
    while (node && /^(?:type_annotation|parenthesized_type|readonly_type)$/.test(node.type))
        node = node.namedChildren[0];
    if (!node) return null;
    if (node.type === "type_identifier") {
        const decl = findTypeDecl(root, node.text);
        if (!decl) return null;
        if (decl.type === "interface_declaration") return closedPropsOf(decl, root, seen);
        if (decl.type === "type_alias_declaration") return closedPropsOf(field(decl, "value"), root, seen);
        return null;
    }
    if (node.type === "interface_declaration") {
        const props = new Set();
        const ext = child(node, "extends_type_clause");
        if (ext) {
            for (const base of named(ext)) {
                const bp = closedPropsOf(base, root, seen);
                if (!bp) return null;
                for (const p of bp) props.add(p);
            }
        }
        const bodyProps = closedPropsOf(field(node, "body"), root, seen);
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
            const sub = closedPropsOf(part, root, seen);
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
function unionWideningLoss(beforeRet, afterRet, beforeRoot, afterRoot) {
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
    const oldProps = closedPropsOf(bUn.inner, beforeRoot);
    if (!oldProps?.size) return null;
    const memberProps = named(aUn.inner).map((m) => closedPropsOf(m, afterRoot));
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
export function wrongUnionWideningReturn(before, now, call) {
    const loss = unionWideningLoss(before.returnType, now.returnType, before.root, now.root);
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
function propTypeInTsType(typeNode, prop, root, seen = new Set()) {
    if (!typeNode || seen.has(typeNode)) return null;
    seen.add(typeNode);
    let node = typeNode;
    while (node && /^(?:type_annotation|parenthesized_type|readonly_type)$/.test(node.type))
        node = node.namedChildren[0];
    if (!node) return null;
    if (node.type === "type_identifier") {
        const decl = findTypeDecl(root, node.text);
        if (!decl) return null;
        return decl.type === "interface_declaration"
            ? propTypeInTsType(field(decl, "body"), prop, root, seen)
            : propTypeInTsType(field(decl, "value"), prop, root, seen);
    }
    if (node.type === "object_type" || node.type === "interface_body") {
        for (const m of named(node)) {
            if (m.type === "property_signature" && nameOf(field(m, "name")) === prop) {
                return field(m, "type");
            }
        }
        return null;
    }
    if (node.type === "union_type") {
        const found = named(node)
            .map((part) => propTypeInTsType(part, prop, root, seen))
            .filter(Boolean);
        if (found.length === named(node).length && found.every((t) => t.text === found[0].text)) return found[0];
        return null;
    }
    return null;
}

/** Resolves TS `obj.prop` argument type when `obj` has a declared type in `callerRoot` (e.g. `options.hashFunction`). */
export function tsMemberArgType(arg, callNode, callerRoot, classifyType) {
    if (arg?.type !== "member_expression") return null;
    const obj = field(arg, "object"),
        prop = field(arg, "property")?.text;
    if (obj?.type !== "identifier" || !prop) return null;
    const objType = localTsTypeNode(obj.text, callNode);
    if (!objType) return null;
    const propType = propTypeInTsType(objType, prop, callerRoot);
    return propType ? classifyType(propType, "ts", callerRoot) : null;
}

/** Resolves a TS callable type node (`function_type` or single-`call_signature` interface/type alias) in `root`. */
export function resolveCallableTypeNode(typeNode, root, seen = new Set()) {
    if (!typeNode || seen.has(typeNode)) return null;
    seen.add(typeNode);
    let node = typeNode;
    while (node && /^(?:type_annotation|parenthesized_type)$/.test(node.type)) node = node.namedChildren[0];
    if (!node) return null;
    if (node.type === "function_type" || node.type === "call_signature") return node;
    if (node.type === "type_identifier") {
        const decl = findTypeDecl(root, node.text);
        if (!decl) return null;
        return resolveCallableTypeNode(
            decl.type === "interface_declaration" ? field(decl, "body") : field(decl, "value"),
            root,
            seen,
        );
    }
    if (node.type === "object_type" || node.type === "interface_body") {
        const calls = named(node).filter((m) => m.type === "call_signature");
        return calls.length === 1 ? calls[0] : null;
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
) {
    if (!callerRoot || lang !== "ts" || change.old.length !== 1 || change.now.length !== 1) return null;
    for (const decl of withinLine(callerRoot, line, /^variable_declarator$/)) {
        if (decl.startPosition.row + 1 !== line) continue;
        const val = field(decl, "value");
        if (val?.type !== "identifier" || val.text !== name) continue;
        const ann = field(decl, "type");
        if (ann) {
            const callable = resolveCallableTypeNode(ann, callerRoot);
            if (callable) {
                const reason = wrongCallbackSignature(
                    change.old[0],
                    change.now[0],
                    callable,
                    lang,
                    callerRoot,
                    typeCtx,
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
        const propType = propTypeInTsType(encRet, localName, callerRoot);
        const callable = propType && resolveCallableTypeNode(propType, callerRoot);
        if (callable) {
            const reason = wrongCallbackSignature(change.old[0], change.now[0], callable, lang, callerRoot, typeCtx);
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

/** True when TS `callerRoot` assigns `obj.<prop> = null` (or `undefined`) on `line` where `obj`'s annotation does not allow it. */
export function isTsForbiddenNullAssign(callerRoot, line, propName, droppedSet) {
    if (!callerRoot || !line || !propName || !droppedSet?.size) return null;
    for (const asgn of withinLine(callerRoot, line, /^assignment_expression$/)) {
        if (asgn.startPosition.row + 1 !== line) continue;
        const lhs = field(asgn, "left"),
            rhs = field(asgn, "right");
        if (lhs?.type !== "member_expression" || field(lhs, "property")?.text !== propName) continue;
        const rhsText = rhs?.text?.trim();
        if (!rhsText || !droppedSet.has(rhsText)) continue;
        const obj = field(lhs, "object");
        if (obj?.type === "identifier") {
            const annText = localTsTypeNode(obj.text, asgn)?.text ?? "";
            // Skip if caller explicitly instantiates generic with `| null` / `| undefined` (e.g. `RefObject<X | null>`).
            if (annText && new RegExp(`\\|\\s*${rhsText}\\b`).test(annText)) continue;
        }
        return rhsText;
    }
    return null;
}
