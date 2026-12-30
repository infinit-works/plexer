/**
 * High-precision TypeScript semantic drift detectors (D1, D2, D3-TS, D9):
 * - D1: Discriminated / mutually-exclusive object-union narrowing (`{ disc: lit, forbidden?: never }`) + union spread
 * - D2: Exported `as const` literal string array/tuple widening + closed bracket property indexing (`this[k]` / `obj[k]`)
 * - D3-TS: Callable type-alias / call-signature (`type FC<P> = { (p: P): R }`) return widening
 * - D9: Cross-file generic type-argument arity mismatch (`Target<A1..Ak>`) inside changed exported signatures
 */
import { child, field, named } from "../../graph/types/nodes.js";
import { escapeRegExp, plural } from "../../util/spans.js";
import { resolveCrossFileDecl, suffixOf } from "../project.js";
import { tsPropsOfType } from "../shape-fit.js";
import { genericTypeArity, tsLiteralKey } from "../ts-fit.js";
import { classifyType, fitsCategory, isUsedSynchronously, returnTypeOf } from "../type-fit.js";

const nameOf = (node) => node.text.replace(/^["']|["']$/g, "");
const lineOf = (node) => node.startPosition.row + 1;

function* within(node, types) {
    if (!node) return;
    if (types.test(node.type)) yield node;
    for (const c of node.namedChildren) yield* within(c, types);
}

function unwrapType(node) {
    let cur = node;
    while (cur && /^(?:type_annotation|parenthesized_type|readonly_type)$/.test(cur.type)) cur = cur.namedChildren[0];
    return cur;
}

function unwrapExpr(node) {
    let cur = node;
    while (cur?.type === "parenthesized_expression" || cur?.type === "non_null_expression") cur = cur.namedChildren[0];
    return cur;
}

/** Finds all top-level or exported `type_alias_declaration` / `interface_declaration` nodes by name in `root`. */
function findTsDeclNodes(root, name) {
    const out = [];
    if (!root || !name) return out;
    for (const n of within(root, /^(?:type_alias|interface|class)_declaration$/)) {
        if (field(n, "name")?.text === name) out.push(n);
    }
    return out;
}

/** True when a TS type expression is `never`, `undefined`, or `never | undefined`. */
function isForbiddenNeverOrUndef(typeNode) {
    const cur = unwrapType(typeNode);
    if (!cur) return false;
    if (cur.type === "union_type") return named(cur).every(isForbiddenNeverOrUndef);
    const raw = cur.text.trim();
    return raw === "never" || raw === "undefined";
}

/** Extracts literal values of a TS type node (`true`, `'a'`, `'a' | 'b'`), or null if non-literal. */
function literalValuesOf(typeNode) {
    const cur = unwrapType(typeNode);
    if (!cur) return null;
    const parts = cur.type === "union_type" ? named(cur) : [cur];
    const out = new Set();
    for (const p of parts) {
        const k = tsLiteralKey(p);
        if (!k) return null;
        out.add(k);
    }
    return out.size ? out : null;
}

/** Extracts property map `{ litVals, isForbidden, isOpt }` for an `object_type` or `interface_body`, or null. */
function summarizeObjectBranch(branchNode) {
    const cur = unwrapType(branchNode);
    if (!cur || (cur.type !== "object_type" && cur.type !== "interface_body")) return null;
    const props = new Map();
    for (const m of named(cur)) {
        if (m.type !== "property_signature") continue;
        const prop = nameOf(field(m, "name"));
        const tNode = field(m, "type");
        if (!prop || !tNode) continue;
        props.set(prop, {
            litVals: literalValuesOf(tNode),
            isForbidden: isForbiddenNeverOrUndef(tNode),
            isOpt: m.children.some((c) => c.type === "?"),
        });
    }
    return props.size ? props : null;
}

/** Recursively flattens nested `union_type` AST nodes (tree-sitter nests leading-`|` unions). */
function flattenUnionNodes(node) {
    const cur = unwrapType(node);
    if (!cur) return [];
    if (cur.type === "union_type") return named(cur).flatMap(flattenUnionNodes);
    return [cur];
}

/** Extracts flattened union branch arrays from a top-level union or an intersection containing a union (`Base & (A | B)`). */
function extractUnionBranches(typeNode) {
    const cur = unwrapType(typeNode);
    if (!cur) return null;
    if (cur.type === "union_type") return flattenUnionNodes(cur);
    if (cur.type === "intersection_type") {
        for (const part of named(cur)) {
            const inner = unwrapType(part);
            if (inner?.type === "union_type") return flattenUnionNodes(inner);
        }
    }
    return null;
}

/** Computes mutually-exclusive `(discKey = discVal) -> forbiddenKeys` pairs for a TS union type, or null. */
function exclusivePairsOfUnion(typeNode) {
    const rawBranches = extractUnionBranches(typeNode);
    if (!rawBranches || rawBranches.length < 2) return null;
    const branches = rawBranches.map(summarizeObjectBranch);
    if (branches.some((b) => !b)) return null;
    // Candidate discriminants: properties present with literal values on EVERY branch.
    const discKeys = [...branches[0].keys()].filter((k) => branches.every((b) => b.get(k)?.litVals?.size > 0));
    if (!discKeys.length) return null;
    const pairs = [];
    for (const discKey of discKeys) {
        const allVals = new Set();
        for (const b of branches) for (const v of b.get(discKey).litVals) allVals.add(v);
        for (const discVal of allVals) {
            const matching = branches.filter((b) => b.get(discKey).litVals.has(discVal));
            if (!matching.length) continue;
            const candidateProps = new Set(matching.flatMap((b) => [...b.keys()]));
            const forbiddenKeys = new Set();
            for (const prop of candidateProps) {
                if (prop === discKey) continue;
                const allForbid = matching.every((b) => b.get(prop)?.isForbidden);
                const someOtherAllows = branches.some(
                    (b) => !b.get(discKey).litVals.has(discVal) && b.has(prop) && !b.get(prop).isForbidden,
                );
                if (allForbid && someOtherAllows) forbiddenKeys.add(prop);
            }
            if (forbiddenKeys.size) pairs.push({ discKey, discVal, forbiddenKeys });
        }
    }
    return pairs.length ? pairs : null;
}

/**
 * D1 Detect: finds TS exported type aliases that newly narrowed into a discriminated / mutually-exclusive
 * object union (e.g. `{ strict?: boolean; getPath?: GetPath }` -> `... & ({ strict?: true; getPath?: GetPath } | { strict: false; getPath?: never })`).
 * Returns `Map<typeName, { exclusivePairs, becameUnion }>`.
 */
export function tsDiscriminatedUnionNarrowings(beforeRoot, afterRoot) {
    const out = new Map();
    if (!beforeRoot || !afterRoot) return out;
    const oldByName = new Map();
    for (const decl of within(beforeRoot, /^type_alias_declaration$/)) {
        const nm = field(decl, "name")?.text;
        if (nm) oldByName.set(nm, field(decl, "value"));
    }
    for (const decl of within(afterRoot, /^type_alias_declaration$/)) {
        const nm = field(decl, "name")?.text;
        const afterVal = nm && field(decl, "value");
        const beforeVal = nm && oldByName.get(nm);
        if (!afterVal || !beforeVal) continue;
        const afterPairs = exclusivePairsOfUnion(afterVal);
        if (!afterPairs) continue;
        const beforePairs = exclusivePairsOfUnion(beforeVal);
        const beforeKeySet = new Set(
            (beforePairs ?? []).flatMap((p) => [...p.forbiddenKeys].map((fk) => `${p.discKey}=${p.discVal}!${fk}`)),
        );
        const newPairs = [];
        for (const p of afterPairs) {
            const addedForbid = new Set(
                [...p.forbiddenKeys].filter((fk) => !beforeKeySet.has(`${p.discKey}=${p.discVal}!${fk}`)),
            );
            if (addedForbid.size) newPairs.push({ discKey: p.discKey, discVal: p.discVal, forbiddenKeys: addedForbid });
        }
        if (newPairs.length) {
            out.set(nm, {
                exclusivePairs: newPairs,
                becameUnion: !extractUnionBranches(beforeVal),
            });
        }
    }
    return out;
}

/** True when a TS type annotation mentions `typeName` directly or as generic `typeName<...>`. */
function tsTypeMentionsName(typeNode, typeName) {
    const cur = unwrapType(typeNode);
    if (!cur) return false;
    if (cur.type === "union_type") {
        const nonNull = named(cur).filter((m) => !/^(?:undefined|null|void)$/.test(m.text.trim()));
        return nonNull.length === 1 && tsTypeMentionsName(nonNull[0], typeName);
    }
    if (cur.type === "generic_type") {
        const g = (field(cur, "name")?.text ?? "").split(".").at(-1);
        if (g === typeName) return true;
        if (/^(?:Partial|Required|Readonly)$/.test(g))
            return tsTypeMentionsName(field(cur, "type_arguments")?.namedChildren?.[0], typeName);
        return false;
    }
    return (
        (cur.type === "type_identifier" || cur.type === "nested_type_identifier") &&
        cur.text.split(".").at(-1) === typeName
    );
}

/** Looks up declared TS type annotation of a local identifier `name` visible at `siteNode`. */
function localIdentTsType(name, siteNode) {
    for (let scope = siteNode.parent; scope; scope = scope.parent) {
        const params = field(scope, "parameters") ?? field(scope, "parameter");
        if (params) {
            for (const p of params.type === "identifier" ? [params] : named(params)) {
                const pn = p.type === "identifier" ? p.text : field(p, "pattern")?.text;
                if (pn === name) return field(p, "type");
            }
        }
        if (!/^(?:statement_block|program)$/.test(scope.type)) continue;
        for (const stmt of scope.namedChildren) {
            if (stmt.startIndex >= siteNode.startIndex) break;
            const inner = stmt.type === "export_statement" ? stmt.namedChildren[0] : stmt;
            if (inner?.type !== "lexical_declaration" && inner?.type !== "variable_declaration") continue;
            for (const d of inner.namedChildren) {
                if (d.type === "variable_declarator" && field(d, "name")?.text === name) return field(d, "type");
            }
        }
    }
    return null;
}

/** Finds declared TS type annotation for an identifier or `this.prop` / `this.#prop` in enclosing scope/class. */
function exprDeclaredTsType(expr, siteNode) {
    const cur = unwrapExpr(expr);
    if (!cur) return null;
    if (cur.type === "identifier") return localIdentTsType(cur.text, siteNode);
    if (cur.type !== "member_expression" || field(cur, "object")?.type !== "this") return null;
    const prop = field(cur, "property")?.text;
    if (!prop) return null;
    for (let at = siteNode.parent; at; at = at.parent) {
        if (at.type !== "class_declaration") continue;
        for (const m of named(field(at, "body"))) {
            if (m.type === "public_field_definition" && field(m, "name")?.text === prop) return field(m, "type");
        }
        return null;
    }
    return null;
}

/** Checks one TS object literal (or ternary branches of object literals) against D1 exclusive pairs and union spreads. */
function checkD1ObjectExpr(rawExpr, typeName, info, callCtx, found) {
    const expr = unwrapExpr(rawExpr);
    if (!expr) return;
    if (expr.type === "ternary_expression") {
        checkD1ObjectExpr(field(expr, "consequence"), typeName, info, callCtx, found);
        checkD1ObjectExpr(field(expr, "alternative"), typeName, info, callCtx, found);
        return;
    }
    if (expr.type !== "object") return;
    const kids = expr.namedChildren;
    const spreads = kids.filter((c) => c.type === "spread_element");
    if (spreads.length > 0) {
        if (!info.becameUnion || kids.length < 2) return;
        const hasUnionSpread = spreads.some((sp) => {
            const target = sp.namedChildren[0];
            const declT = exprDeclaredTsType(target, expr);
            if (declT && tsTypeMentionsName(declT, typeName)) return true;
            const evCls = callCtx?.evalExprType?.(target, expr);
            return evCls?.kind === "nominal" && evCls.name === typeName;
        });
        if (hasUnionSpread) {
            found.push({
                line: lineOf(expr),
                name: typeName,
                symbol: typeName,
                reason: `is now a discriminated union (spreading \`${typeName}\` loses discriminant narrowing)`,
            });
        }
        return;
    }
    const pairs = new Map();
    for (const item of kids) {
        if (item.type === "pair") {
            const k = nameOf(field(item, "key"));
            const v = field(item, "value");
            if (k && v) pairs.set(k, { node: item, val: v });
        } else if (item.type === "shorthand_property_identifier") {
            pairs.set(item.text, { node: item, val: item });
        }
    }
    for (const { discKey, discVal, forbiddenKeys } of info.exclusivePairs) {
        const discEntry = pairs.get(discKey);
        if (!discEntry || tsLiteralKey(discEntry.val) !== discVal) continue;
        for (const fk of forbiddenKeys) {
            const fEntry = pairs.get(fk);
            if (!fEntry || fEntry.val.text.trim() === "undefined") continue;
            found.push({
                line: lineOf(fEntry.node),
                name: fk,
                symbol: `${typeName}.${fk}`,
                reason: `is not allowed when \`${discKey}\` is ${discVal}`,
            });
        }
    }
}

/** Extracts non-`this` parameter type AST nodes for a target function/constructor node in `before`. */
function paramTypesOfTargetNode(before, targetNode, isNew, calleeName) {
    if (!targetNode || !before.files.has(targetNode.path)) return null;
    const targetRoot = before.tree(targetNode.path);
    if (!targetRoot) return null;
    const m = /\d+/.exec(targetNode.span ?? "");
    const startLine = m ? Number(m[0]) : 0;
    const declRe = isNew
        ? /^method_definition$/
        : /^(?:function_declaration|method_definition|arrow_function|function_expression|function_signature)$/;
    for (const fn of within(targetRoot, declRe)) {
        if (startLine && Math.abs(lineOf(fn) - startLine) > 2) continue;
        const fnName = field(fn, "name")?.text;
        if (isNew && fnName !== "constructor") continue;
        if (!isNew && calleeName && fnName && fnName !== calleeName) continue;
        return named(field(fn, "parameters"))
            .filter((p) => !(p.type === "required_parameter" && field(p, "pattern")?.type === "this"))
            .map((p) => field(p, "type"));
    }
    return null;
}

/** Resolves declared parameter types for a TS `new Ctor(...)` or `fn(...)` call via `before.linker`. */
function callParamTypesOf(before, file, callNode) {
    const line = lineOf(callNode);
    const { evaluator, repository } = before.linker;
    const isNew = callNode.type === "new_expression";
    const calleeName = (isNew ? field(callNode, "constructor") : field(callNode, "function"))?.text
        ?.split(".")
        .at(-1)
        ?.replace(/<.*$/, "");
    for (const list of Object.values(file?.uses ?? {})) {
        for (let i = 0; i < list.length; i += 3) {
            if (list[i] !== line) continue;
            const val = evaluator.evaluate(file, list[i + 2]);
            if (!val?.node || before.linker.isGuess(val, file)) continue;
            let targetNode = val.node;
            if (isNew && targetNode.kind === "class") {
                const ctor = evaluator.memberOfClass({ node: targetNode, isInstance: true }, "constructor");
                if (ctor?.node) targetNode = ctor.node;
            }
            const res = paramTypesOfTargetNode(before, targetNode, isNew, calleeName);
            if (res) return res;
        }
    }
    if (!isNew || !calleeName) return null;
    const clsNodes = repository.named(calleeName).filter((n) => n.kind === "class");
    const ctor =
        clsNodes.length === 1 ? evaluator.memberOfClass({ node: clsNodes[0], isInstance: true }, "constructor") : null;
    return paramTypesOfTargetNode(before, ctor?.node, true, calleeName);
}

/** D1 Check: validates caller object literals and spreads flowing into narrowed discriminated-union types. */
export function checkTsDiscriminatedUnionUses(before, file, userTree, unionMap, callCtx) {
    if (!unionMap?.size || !userTree) return [];
    const found = [];
    const matchEntry = (typeNode) => {
        for (const [typeName, info] of unionMap) {
            if (tsTypeMentionsName(typeNode, typeName)) return [typeName, info];
        }
        return null;
    };
    for (const cur of within(
        userTree,
        /^(?:variable_declarator|satisfies_expression|return_statement|arrow_function|call_expression|new_expression)$/,
    )) {
        if (cur.type === "variable_declarator") {
            const hit = matchEntry(field(cur, "type"));
            if (hit) checkD1ObjectExpr(field(cur, "value"), hit[0], hit[1], callCtx, found);
        } else if (cur.type === "satisfies_expression") {
            const hit = matchEntry(cur.namedChildren.at(-1));
            if (hit) checkD1ObjectExpr(cur.namedChildren[0], hit[0], hit[1], callCtx, found);
        } else if (cur.type === "arrow_function") {
            const body = field(cur, "body");
            const hit = body && body.type !== "statement_block" ? matchEntry(field(cur, "return_type")) : null;
            if (hit) checkD1ObjectExpr(body, hit[0], hit[1], callCtx, found);
        } else if (cur.type === "return_statement") {
            let enc = cur.parent;
            while (
                enc &&
                !/^(?:function_declaration|arrow_function|function_expression|method_definition)$/.test(enc.type)
            )
                enc = enc.parent;
            const hit = enc ? matchEntry(field(enc, "return_type")) : null;
            if (hit) checkD1ObjectExpr(cur.namedChildren[0], hit[0], hit[1], callCtx, found);
        } else if (cur.type === "call_expression" || cur.type === "new_expression") {
            const args = named(field(cur, "arguments"));
            if (!args.length) continue;
            const hasObjArg = args.some((a) => {
                const u = unwrapExpr(a);
                return u?.type === "object" || u?.type === "ternary_expression";
            });
            if (!hasObjArg) continue;
            const pTypes = callParamTypesOf(before, file, cur);
            if (!pTypes) continue;
            for (let i = 0; i < Math.min(args.length, pTypes.length); i++) {
                const hit = matchEntry(pTypes[i]);
                if (hit) checkD1ObjectExpr(args[i], hit[0], hit[1], callCtx, found);
            }
        }
    }
    return found;
}

// ---------------------------------------------------------------------------
// D2: Exported `as const` literal string array/tuple widening + closed bracket indexing
// ---------------------------------------------------------------------------

/** Collects `Map<constName, Set<string>>` for exported `as const` string literal arrays in `root`. */
function collectAsConstStringArrays(root) {
    const out = new Map();
    if (!root) return out;
    for (const stmt of root.namedChildren) {
        if (stmt.type !== "export_statement") continue;
        const decl = field(stmt, "declaration");
        if (decl?.type !== "lexical_declaration") continue;
        for (const v of decl.namedChildren) {
            if (v.type !== "variable_declarator") continue;
            const nm = field(v, "name")?.text;
            let val = unwrapExpr(field(v, "value"));
            if (!nm || !val) continue;
            let arr = null;
            if (val.type === "as_expression" && /\bas\s+const\s*$/.test(val.text)) {
                const inner = unwrapExpr(val.namedChildren[0]);
                if (inner?.type === "array") arr = inner;
            } else if (val.type === "array") {
                const ann = field(v, "type")?.text ?? "";
                if (/\breadonly\s*\[/.test(ann)) arr = val;
            }
            if (!arr || !arr.namedChildren.length) continue;
            if (!arr.namedChildren.every((el) => el.type === "string")) continue;
            out.set(nm, new Set(arr.namedChildren.map((el) => nameOf(el))));
        }
    }
    return out;
}

/**
 * D2 Detect: finds exported `as const` string arrays that gained new string literals.
 * Returns `Map<constName, { oldLiterals: Set<string>, addedLiterals: string[] }>`.
 */
export function widenedAsConstStringArrays(beforeRoot, afterRoot) {
    const oldMap = collectAsConstStringArrays(beforeRoot);
    const newMap = collectAsConstStringArrays(afterRoot);
    const out = new Map();
    for (const [name, afterSet] of newMap) {
        const beforeSet = oldMap.get(name);
        if (!beforeSet?.size) continue;
        const added = [...afterSet].filter((s) => !beforeSet.has(s));
        if (added.length) out.set(name, { oldLiterals: beforeSet, addedLiterals: added });
    }
    return out;
}

/** Extracts public declared property names and index-sig/super status from a TS `class_declaration`. */
function closedClassProps(clsNode) {
    const props = new Set();
    let hasIndexSig = false;
    const heritage = child(clsNode, "class_heritage");
    const hasSuper = Boolean(heritage && [...within(heritage, /^extends_clause$/)].length > 0);
    for (const m of named(field(clsNode, "body"))) {
        if (m.type === "index_signature") {
            hasIndexSig = true;
            continue;
        }
        if (m.type === "public_field_definition" || m.type === "method_definition") {
            const nm = field(m, "name");
            if (nm && nm.type !== "private_property_identifier" && nm.type !== "computed_property_name")
                props.add(nameOf(nm));
        }
    }
    return { name: field(clsNode, "name")?.text ?? "class", props, hasIndexSig, hasSuper };
}

/** Checks subscript expressions `recv[iterVar]` inside `body` against widened `as const` literals. */
function checkIterVarSubscripts(body, iterVar, constName, info, userTree, resolveCtx, found) {
    for (const sub of within(body, /^subscript_expression$/)) {
        const idx = field(sub, "index");
        if (idx?.type !== "identifier" || idx.text !== iterVar) continue;
        const obj = unwrapExpr(field(sub, "object"));
        if (!obj) continue;
        if (obj.type === "this") {
            let cls = sub.parent;
            while (cls && cls.type !== "class_declaration") cls = cls.parent;
            if (!cls) continue;
            const summary = closedClassProps(cls);
            if (summary.hasIndexSig || summary.hasSuper) continue;
            if (![...info.oldLiterals].every((lit) => summary.props.has(lit))) continue;
            const missing = info.addedLiterals.filter((lit) => !summary.props.has(lit));
            if (missing.length) {
                found.push({
                    line: lineOf(sub),
                    name: constName,
                    symbol: constName,
                    reason: `added \`${missing[0]}\` (missing on \`${summary.name}\`)`,
                });
            }
            continue;
        }
        const declT = exprDeclaredTsType(obj, sub);
        if (!declT) continue;
        const summary = tsPropsOfType(declT, userTree, new Set(), resolveCtx);
        if (!summary || summary.hasIndexSig || summary.hasUnknownBase) continue;
        if (![...info.oldLiterals].every((lit) => summary.props.has(lit))) continue;
        const missing = info.addedLiterals.filter((lit) => !summary.props.has(lit));
        if (missing.length) {
            found.push({
                line: lineOf(sub),
                name: constName,
                symbol: constName,
                reason: `added \`${missing[0]}\` (missing on indexed object)`,
            });
        }
    }
}

/** D2 Check: traces `CONST` and `[...CONST, ...]` iteration variables into closed bracket indexing `this[k]` / `obj[k]`. */
export function checkAsConstWideningUses(before, user, userTree, widenedMap) {
    if (!widenedMap?.size || !userTree) return [];
    const found = [];
    const resolveCtx = { project: before, path: user, depth: 0 };
    // Map local array variables derived from spreading a widened `as const` array: `const all = [...METHODS, ...]`.
    const derivedArrays = new Map();
    for (const [cName, info] of widenedMap) derivedArrays.set(cName, { constName: cName, info });
    for (const decl of within(userTree, /^variable_declarator$/)) {
        const varName = field(decl, "name")?.text;
        const val = unwrapExpr(field(decl, "value"));
        if (!varName || val?.type !== "array") continue;
        for (const el of val.namedChildren) {
            if (el.type === "spread_element" && el.namedChildren[0]?.type === "identifier") {
                const hit = widenedMap.get(el.namedChildren[0].text);
                if (hit) derivedArrays.set(varName, { constName: el.namedChildren[0].text, info: hit });
            }
        }
    }
    // Check `arr.forEach((k) => ...)` / `arr.map((k) => ...)`
    for (const call of within(userTree, /^call_expression$/)) {
        const fn = field(call, "function");
        if (fn?.type !== "member_expression") continue;
        const mName = field(fn, "property")?.text;
        if (!/^(?:forEach|map|filter|flatMap|some|every)$/.test(mName ?? "")) continue;
        const recv = unwrapExpr(field(fn, "object"));
        const hit = recv?.type === "identifier" ? derivedArrays.get(recv.text) : null;
        if (!hit) continue;
        const cb = named(field(call, "arguments"))[0];
        if (!cb || (cb.type !== "arrow_function" && cb.type !== "function_expression")) continue;
        const pNode = field(cb, "parameters") ?? field(cb, "parameter");
        const firstParam = pNode?.type === "identifier" ? pNode : named(pNode)[0];
        const iterVar = firstParam?.type === "identifier" ? firstParam.text : field(firstParam, "pattern")?.text;
        const body = field(cb, "body");
        if (iterVar && body)
            checkIterVarSubscripts(body, iterVar, hit.constName, hit.info, userTree, resolveCtx, found);
    }
    // Check `for (const k of arr) { ... }`
    for (const loop of within(userTree, /^for_in_statement$/)) {
        if (!loop.children.some((c) => c.type === "of")) continue;
        const right = unwrapExpr(field(loop, "right"));
        const hit = right?.type === "identifier" ? derivedArrays.get(right.text) : null;
        if (!hit) continue;
        const left = field(loop, "left");
        const iterVar = left?.text?.replace(/^(?:const|let|var)\s+/, "").trim();
        const body = field(loop, "body");
        if (iterVar && /^[A-Za-z_$][\w$]*$/.test(iterVar) && body) {
            checkIterVarSubscripts(body, iterVar, hit.constName, hit.info, userTree, resolveCtx, found);
        }
    }
    return found;
}

// ---------------------------------------------------------------------------
// D3-TS: Callable type-alias / call-signature return widening (e.g. `type FC<P> = { (p: P): R }`)
// ---------------------------------------------------------------------------

/** Extracts the single call signature's return-type AST node from a TS type alias or interface, or null. */
function callableTypeReturnNode(decl) {
    const body = decl.type === "interface_declaration" ? field(decl, "body") : unwrapType(field(decl, "value"));
    if (!body) return null;
    if (body.type === "function_type") return field(body, "return_type");
    if (body.type === "object_type" || body.type === "interface_body") {
        const sigs = named(body).filter((m) => m.type === "call_signature");
        if (sigs.length === 1) return field(sigs[0], "return_type") ?? field(sigs[0], "type");
    }
    return null;
}

/** Flattens a classified type descriptor into its top-level union member list. */
function unionMembersOf(cls) {
    if (!cls) return [];
    return cls.kind === "union" ? cls.members.flatMap(unionMembersOf) : [cls];
}

/** True when a TS `Promise<T>` branch is compatible with a target type (rejecting concrete non-Promise classes/interfaces). */
function tsBranchFitsTarget(branch, target, typeCtx) {
    if (!branch || !target || branch.kind === "open" || target.kind === "open") return true;
    if (target.kind === "union") return target.members.some((m) => tsBranchFitsTarget(branch, m, typeCtx));
    if (branch.kind === "promise") {
        if (target.kind === "promise")
            return !branch.inner || !target.inner || tsBranchFitsTarget(branch.inner, target.inner, typeCtx);
        if (target.kind === "nominal") return Boolean(typeCtx?.isTsPossiblePromiseAlias?.(target));
        return false;
    }
    if (branch.kind === "union") return branch.members.every((m) => tsBranchFitsTarget(m, target, typeCtx));
    if (branch.kind === "list") {
        if (target.kind === "list")
            return !branch.elem || !target.elem || tsBranchFitsTarget(branch.elem, target.elem, typeCtx);
        if (target.kind === "nominal") return false;
        return false;
    }
    return fitsCategory(branch, target, "ts", typeCtx);
}

/**
 * D3-TS Detect: finds exported TS callable type aliases/interfaces whose call-signature return type widened
 * (added a `Promise<...>` branch or a concrete new union branch incompatible with the old return type).
 */
export function widenedTsCallableReturnTypes(beforeRoot, afterRoot, beforeCtx, afterCtx, typeCtx) {
    const out = new Map();
    if (!beforeRoot || !afterRoot) return out;
    const read = (root) => {
        const map = new Map();
        for (const decl of within(root, /^(?:type_alias|interface)_declaration$/)) {
            const nm = field(decl, "name")?.text;
            const ret = nm && callableTypeReturnNode(decl);
            if (ret) map.set(nm, ret);
        }
        return map;
    };
    const oldMap = read(beforeRoot);
    const newMap = read(afterRoot);
    for (const [name, afterRet] of newMap) {
        const beforeRet = oldMap.get(name);
        if (!beforeRet) continue;
        const oldCls = classifyType(beforeRet, "ts", beforeRoot, new Set(), beforeCtx);
        const newCls = classifyType(afterRet, "ts", afterRoot, new Set(), afterCtx);
        if (!oldCls || !newCls || oldCls.kind === "open" || newCls.kind === "open" || oldCls.raw === newCls.raw)
            continue;
        const oldBranches = unionMembersOf(oldCls);
        const newBranches = unionMembersOf(newCls);
        const hadPromise = oldBranches.some((b) => b.kind === "promise");
        const addedPromise = !hadPromise && newBranches.some((b) => b.kind === "promise");
        const addedBranches = newBranches.filter(
            (nb) => !oldBranches.some((ob) => tsBranchFitsTarget(nb, ob, typeCtx)),
        );
        if (addedPromise || addedBranches.length) {
            out.set(name, {
                oldCls,
                newCls,
                oldBranches,
                addedBranches,
                addedPromise,
                oldRaw: oldCls.raw,
                newRaw: newCls.raw,
            });
        }
    }
    return out;
}

/** Resolves the expected return type classification at `callExpr` (handling `return [callExpr]` inside `T[]` return). */
function expectedTypeForTsExpr(callExpr, userTree, resolveCtx) {
    let at = callExpr;
    while (at.parent?.type === "parenthesized_expression") at = at.parent;
    let wrappedInArray = false;
    if (at.parent?.type === "array") {
        wrappedInArray = true;
        at = at.parent;
        while (at.parent?.type === "parenthesized_expression") at = at.parent;
    }
    const p = at.parent;
    let targetNode = null;
    if (p?.type === "variable_declarator") targetNode = field(p, "type");
    else if (p?.type === "return_statement" || (p?.type === "arrow_function" && field(p, "body")?.id === at.id)) {
        let enc = p.type === "arrow_function" ? p : p.parent;
        while (enc && !/^(?:function_declaration|arrow_function|function_expression|method_definition)$/.test(enc.type))
            enc = enc.parent;
        targetNode = enc && returnTypeOf(enc, resolveCtx.path);
    }
    if (!targetNode) return null;
    let cls = classifyType(targetNode, "ts", userTree, new Set(), resolveCtx);
    if (wrappedInArray) cls = cls?.kind === "list" ? cls.elem : null;
    return cls;
}

/** Collects `as Type` casts directly contributing to a variable initializer (never entering function/class bodies or call args). */
function collectInitAsExpressions(expr, out) {
    if (!expr) return;
    if (expr.type === "as_expression") {
        out.push(expr);
        return;
    }
    if (
        /^(?:parenthesized_expression|binary_expression|ternary_expression|member_expression|subscript_expression|non_null_expression)$/.test(
            expr.type,
        )
    ) {
        for (const child of expr.namedChildren) collectInitAsExpressions(child, out);
    }
}

/** True when local variable `varName` is typed as (or initialized from a cast/alias mentioning) `typeName` in `userTree`. */
function localVarHasCallableType(varName, siteNode, typeName, userTree, resolveCtx, callCtx) {
    const declT = exprDeclaredTsType({ type: "identifier", text: varName, parent: siteNode }, siteNode);
    if (declT && tsTypeMentionsName(declT, typeName)) return true;
    const evCls = callCtx?.evalExprType?.(siteNode, siteNode);
    if (evCls?.kind === "nominal" && evCls.name === typeName) return true;
    // Check direct initializer expressions for `as TypeAlias` whose alias mentions `typeName` (e.g. `type Wrapped = Callable<any> & { ... }`).
    for (let scope = siteNode.parent; scope; scope = scope.parent) {
        if (!/^(?:statement_block|program)$/.test(scope.type)) continue;
        for (const stmt of scope.namedChildren) {
            if (stmt.startIndex >= siteNode.startIndex) break;
            const inner = stmt.type === "export_statement" ? stmt.namedChildren[0] : stmt;
            if (inner?.type !== "lexical_declaration" && inner?.type !== "variable_declaration") continue;
            for (const d of inner.namedChildren) {
                if (d.type !== "variable_declarator" || field(d, "name")?.text !== varName) continue;
                const init = field(d, "value");
                if (!init) continue;
                const casts = [];
                collectInitAsExpressions(init, casts);
                for (const asExpr of casts) {
                    const castT = asExpr.namedChildren.at(-1);
                    if (tsTypeMentionsName(castT, typeName)) return true;
                    const aliasName = unwrapType(castT)?.text?.replace(/<.*$/, "").trim();
                    if (!aliasName) continue;
                    const decls = findTsDeclNodes(userTree, aliasName);
                    if (decls.some((dn) => new RegExp(`(?<!\\w)${escapeRegExp(typeName)}(?!\\w)`).test(dn.text)))
                        return true;
                }
            }
        }
    }
    return false;
}

/** D3-TS Check: checks `fn(...)` and `fn.call(...)` invocations of widened TS callable types in `userTree`. */
export function checkTsCallableReturnUses(before, user, userTree, widenedCallables, callCtx) {
    if (!widenedCallables?.size || !userTree) return [];
    const found = [];
    const resolveCtx = { project: before, path: user, depth: 0 };
    for (const call of within(userTree, /^call_expression$/)) {
        const fnExpr = field(call, "function");
        let calleeIdent = null;
        if (fnExpr?.type === "identifier") calleeIdent = fnExpr;
        else if (
            fnExpr?.type === "member_expression" &&
            /^(?:call|apply)$/.test(field(fnExpr, "property")?.text ?? "") &&
            field(fnExpr, "object")?.type === "identifier"
        ) {
            calleeIdent = field(fnExpr, "object");
        }
        if (!calleeIdent) continue;
        for (const [typeName, info] of widenedCallables) {
            if (!localVarHasCallableType(calleeIdent.text, calleeIdent, typeName, userTree, resolveCtx, callCtx))
                continue;
            if (
                info.addedPromise &&
                isUsedSynchronously({ node: call }, "ts", user, { ...callCtx, callerRoot: userTree })
            ) {
                found.push({
                    line: lineOf(call),
                    name: typeName,
                    symbol: typeName,
                    reason: `returns ${info.newRaw} (may need \`await\`)`,
                });
                break;
            }
            const targetCls = expectedTypeForTsExpr(call, userTree, resolveCtx);
            if (!targetCls || targetCls.kind === "open") continue;
            const oldAllFit = info.oldBranches.every((b) => tsBranchFitsTarget(b, targetCls, callCtx));
            const newBreaks = info.addedBranches.some((b) => !tsBranchFitsTarget(b, targetCls, callCtx));
            if (oldAllFit && newBreaks) {
                found.push({
                    line: lineOf(call),
                    name: typeName,
                    symbol: typeName,
                    reason: `returns ${info.newRaw}, not ${info.oldRaw}`,
                });
                break;
            }
        }
    }
    return found;
}

// ---------------------------------------------------------------------------
// D9: Cross-file generic type-argument arity mismatch inside changed exported signatures
// ---------------------------------------------------------------------------

const TS_BUILTIN_GENERICS = new Set([
    "Array",
    "ReadonlyArray",
    "Promise",
    "PromiseLike",
    "Record",
    "Partial",
    "Required",
    "Readonly",
    "Pick",
    "Omit",
    "Exclude",
    "Extract",
    "NonNullable",
    "Parameters",
    "ConstructorParameters",
    "ReturnType",
    "InstanceType",
    "Awaited",
    "Map",
    "WeakMap",
    "Set",
    "WeakSet",
    "ReadonlyMap",
    "ReadonlySet",
    "Iterable",
    "AsyncIterable",
    "Iterator",
    "AsyncIterator",
    "Generator",
    "AsyncGenerator",
    "Uppercase",
    "Lowercase",
    "Capitalize",
    "Uncapitalize",
    "NoInfer",
    "ThisParameterType",
    "OmitThisParameter",
    "ThisType",
]);

/** Computes `{ min, max }` type-parameter bounds for a single TS declaration node. */
function typeParamArityOfNode(decl) {
    const tp = field(decl, "type_parameters");
    let min = 0,
        max = 0;
    if (!tp) return { min, max };
    for (const p of named(tp)) {
        max++;
        if (!field(p, "value") && !child(p, "default_type")) min++;
    }
    return { min, max };
}

/** Computes union generic type-param arity `{ min, max }` across all declarations of `name` in `root` (including generic functions/consts). */
function tsDeclaredGenericArity(root, name, isType) {
    if (!root || !name) return null;
    const nodes = isType
        ? findTsDeclNodes(root, name)
        : [...within(root, /^(?:function_declaration|function_signature|variable_declarator)$/)].flatMap((n) => {
              if (field(n, "name")?.text !== name) return [];
              if (n.type !== "variable_declarator") return [n];
              const val = unwrapExpr(field(n, "value"));
              return val?.type === "arrow_function" || val?.type === "function_expression" ? [val] : [];
          });
    if (!nodes.length) return null;
    let min = Infinity,
        max = 0;
    for (const d of nodes) {
        if (isType && !genericTypeArity(root, name, false)) return null;
        const ar = typeParamArityOfNode(d);
        if (ar.min < min) min = ar.min;
        if (ar.max > max) max = ar.max;
    }
    return min <= max ? { min, max } : null;
}

/** Finds enclosing exported symbol suffix (`Foo`, `App.get`, `createClient`) for a node in the edited TS file, or null. */
function enclosingExportedSymbol(node) {
    let memberName = null;
    for (let at = node.parent; at; at = at.parent) {
        if (
            at.type === "public_field_definition" ||
            at.type === "method_definition" ||
            at.type === "property_signature" ||
            at.type === "method_signature"
        ) {
            memberName ??= field(at, "name")?.text ?? null;
        }
        if (
            at.type === "class_declaration" ||
            at.type === "interface_declaration" ||
            at.type === "type_alias_declaration" ||
            at.type === "function_declaration"
        ) {
            const top = field(at, "name")?.text;
            if (!top) return null;
            return { top, symbol: memberName ? `${top}.${memberName}` : top };
        }
        if (at.type === "variable_declarator" && at.parent?.parent?.type === "export_statement") {
            const top = field(at, "name")?.text;
            if (top) return { top, symbol: top };
        }
    }
    return null;
}

/** Collects generic instantiation `(name, argCount, isType)` signatures inside `root`. */
function collectGenericInstantiations(root) {
    const counts = new Set();
    const list = [];
    if (!root) return { counts, list };
    for (const gen of within(root, /^generic_type$/)) {
        const nm = field(gen, "name")?.text;
        const ta = field(gen, "type_arguments");
        if (!nm || !ta || nm.includes(".") || TS_BUILTIN_GENERICS.has(nm)) continue;
        const k = named(ta).length;
        const owner = enclosingExportedSymbol(gen);
        if (!owner) continue;
        const key = `T:${owner.top}:${nm}:${k}`;
        counts.add(key);
        list.push({ name: nm, k, isType: true, owner, key, line: lineOf(gen) });
    }
    for (const call of within(root, /^call_expression$/)) {
        const ta = field(call, "type_arguments");
        const fn = field(call, "function");
        if (!ta || fn?.type !== "identifier") continue;
        const nm = fn.text;
        if (TS_BUILTIN_GENERICS.has(nm)) continue;
        const k = named(ta).length;
        const owner = enclosingExportedSymbol(call);
        if (!owner) continue;
        const key = `V:${owner.top}:${nm}:${k}`;
        counts.add(key);
        list.push({ name: nm, k, isType: false, owner, key, line: lineOf(call) });
    }
    return { counts, list };
}

/**
 * D9 Detect: finds newly added/changed cross-file generic type-argument arity mismatches inside changed
 * declarations of `path`, returning `Map<exportedSymbolOrTop, { targetName, k, min, max, symbol }>`.
 */
export function tsCrossFileGenericArityMismatches(after, path, beforeRoot, afterRoot, names, edited = []) {
    const out = new Map();
    if (!beforeRoot || !afterRoot) return out;
    const editedSet = new Set(edited);
    const oldInst = collectGenericInstantiations(beforeRoot);
    const newInst = collectGenericInstantiations(afterRoot);
    const changedRoots = new Set();
    for (const n of names) {
        if (!n) continue;
        changedRoots.add(n);
        if (n.includes(".")) changedRoots.add(n.slice(0, n.indexOf(".")));
    }
    const hasFileScopeChange = names.has("");
    for (const inst of newInst.list) {
        if (oldInst.counts.has(inst.key)) continue;
        if (!hasFileScopeChange && !changedRoots.has(inst.owner.top) && !changedRoots.has(inst.owner.symbol)) continue;
        // Skip type parameters declared locally in the edited file.
        const hit = resolveCrossFileDecl(after, path, inst.name, { isType: inst.isType });
        if (!hit?.root || hit.path === path || editedSet.has(hit.path)) continue;
        const arity = tsDeclaredGenericArity(hit.root, hit.name, inst.isType);
        if (!arity) continue;
        if (inst.k < arity.min || inst.k > arity.max) {
            const detail = {
                targetName: hit.name,
                k: inst.k,
                min: arity.min,
                max: arity.max,
                symbol: inst.owner.symbol,
                top: inst.owner.top,
            };
            out.set(inst.owner.symbol, detail);
        }
    }
    return out;
}

/** D9 Check: flags callers in `user` referencing an exported symbol of `path` whose signature has a cross-file generic arity error. */
export function checkTsPoisonedGenericCallers(before, path, file, mismatches) {
    if (!mismatches?.size || !file) return [];
    const { evaluator } = before.linker;
    const found = [];
    const seen = new Set();
    for (const uses of Object.values(file.uses ?? {})) {
        for (let i = 0; i < uses.length; i += 3) {
            const line = uses[i];
            const term = uses[i + 2];
            const val = evaluator.evaluate(file, term);
            const node = val?.node;
            if (!node || node.path !== path || before.linker.isGuess(val, file)) continue;
            const suf = suffixOf(node.id);
            const top = suf.includes(".") ? suf.slice(0, suf.indexOf(".")) : suf;
            const hit = mismatches.get(suf) ?? mismatches.get(top);
            if (!hit) continue;
            const dedupe = `${line} ${hit.symbol}`;
            if (seen.has(dedupe)) continue;
            seen.add(dedupe);
            const expected =
                hit.min === hit.max ? plural(hit.max, "type argument") : `${hit.min}-${hit.max} type arguments`;
            found.push({
                line,
                name: hit.targetName,
                symbol: hit.symbol,
                reason: `passes ${hit.k} type arguments to \`${hit.targetName}\` (expects ${expected})`,
            });
        }
    }
    return found;
}
