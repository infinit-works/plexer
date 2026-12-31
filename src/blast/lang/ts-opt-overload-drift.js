/**
 * Witness-based TS optional->required property & TS/Python multi-overload removal detectors:
 * 1. TS Optional -> Required Property:
 *    - Exported `interface` / object `type` property changing `prop?: T` -> `prop: T` (where `T` does NOT include `undefined`)
 *    - Flags cross-file typed object-literal constructions (var decl, satisfies, return, arrow body, call arg —
 *      STRICTLY skipping object literals containing `...spread` or computed keys) that omit `prop`.
 * 2. Multi-Overload Removal (TS & Python `@overload`):
 *    - Multi-overload TS or Python (`@overload`) function/method removing an overload signature when a cross-file
 *      call site matched ONLY the removed overload (by arity/keywords or literal/primitive arg type) and matches
 *      NONE of the surviving overloads.
 */
import { field, named } from "../../graph/types/nodes.js";
import { plural } from "../../util/spans.js";
import { functionsOf, misfit } from "../call-fit.js";
import { lastName, resolveCrossFileDecl, suffixOf } from "../project.js";
import { tsLiteralKey } from "../ts-fit.js";
import { classifyType, fitsCategory, langOfPath, typeOfArg } from "../type-fit.js";

const lineOf = (node) => node.startPosition.row + 1;
const nameOf = (node) => node.text.replace(/^["']|["']$/g, "");
const quoted = (names) => names.map((n) => `\`${n}\``).join(", ");

function* within(node, types) {
    if (!node) return;
    if (types.test(node.type)) yield node;
    for (const c of node.namedChildren) yield* within(c, types);
}

function unwrapTsType(node) {
    let cur = node;
    while (cur && /^(?:type_annotation|parenthesized_type|readonly_type)$/.test(cur.type)) cur = cur.namedChildren[0];
    return cur;
}

function unwrapExpr(node) {
    let cur = node;
    while (cur?.type === "parenthesized_expression" || cur?.type === "non_null_expression") cur = cur.namedChildren[0];
    return cur;
}

// ---------------------------------------------------------------------------
// Part A: TS Optional -> Required Property (`prop?: T` -> `prop: T`, T excludes undefined)
// ---------------------------------------------------------------------------

/** True when a TS type node includes `undefined`, `any`, `unknown`, or `never`. */
function tsTypeAllowsUndefinedOrOpen(typeNode) {
    const cur = unwrapTsType(typeNode);
    if (!cur) return true;
    if (cur.type === "union_type") return named(cur).some(tsTypeAllowsUndefinedOrOpen);
    const raw = cur.text.trim();
    return raw === "undefined" || raw === "any" || raw === "unknown" || raw === "never";
}

function collectExportedTsObjectTypes(root) {
    const out = new Map();
    if (!root) return out;
    const exportedNames = new Set();
    const recordDecl = (decl) => {
        const nm = field(decl, "name")?.text;
        const body = decl.type === "interface_declaration" ? field(decl, "body") : unwrapTsType(field(decl, "value"));
        if (!nm || (body?.type !== "interface_body" && body?.type !== "object_type")) return;
        const props = new Map();
        for (const m of named(body)) {
            if (m.type !== "property_signature") continue;
            const pName = nameOf(field(m, "name"));
            if (!pName) continue;
            props.set(pName, {
                isOpt: m.children.some((c) => c.type === "?"),
                typeNode: field(m, "type"),
            });
        }
        if (props.size) out.set(nm, props);
    };
    for (const stmt of root.namedChildren) {
        if (stmt.type !== "export_statement") continue;
        const decl = field(stmt, "declaration");
        if (decl && (decl.type === "interface_declaration" || decl.type === "type_alias_declaration")) {
            recordDecl(decl);
        }
        for (const spec of within(stmt, /^export_specifier$/)) {
            const nm = field(spec, "name")?.text;
            if (nm) exportedNames.add(nm);
        }
    }
    if (exportedNames.size) {
        for (const decl of within(root, /^(?:interface|type_alias)_declaration$/)) {
            const nm = field(decl, "name")?.text;
            if (nm && exportedNames.has(nm) && !out.has(nm)) recordDecl(decl);
        }
    }
    return out;
}

/**
 * Detects exported TS `interface` / object `type` properties changing `prop?: T` -> `prop: T`
 * (strictly excluding `T` containing `undefined` / `any` / `unknown` or nullable type aliases).
 */
export function tsOptToReqProps(beforeRoot, afterRoot, afterCtx = null) {
    if (!beforeRoot || !afterRoot) return null;
    const oldMap = collectExportedTsObjectTypes(beforeRoot);
    const newMap = collectExportedTsObjectTypes(afterRoot);
    const out = new Map();
    for (const [typeName, newProps] of newMap) {
        const oldProps = oldMap.get(typeName);
        if (!oldProps) continue;
        const newlyRequired = [];
        const oldRequired = new Set();
        for (const [p, ov] of oldProps) if (!ov.isOpt) oldRequired.add(p);
        for (const [p, nv] of newProps) {
            const ov = oldProps.get(p);
            if (!ov || !ov.isOpt || nv.isOpt) continue;
            if (tsTypeAllowsUndefinedOrOpen(nv.typeNode)) continue;
            const cls = classifyType(nv.typeNode, "ts", afterRoot, new Set(), afterCtx);
            if (!cls || cls.kind === "open" || cls.nullable) continue;
            newlyRequired.push(p);
        }
        if (newlyRequired.length) out.set(typeName, { newlyRequired, oldRequired });
    }
    return out.size ? out : null;
}

function localTsTypeNames(root) {
    const names = new Set();
    if (!root) return names;
    for (const decl of within(root, /^(?:interface|type_alias)_declaration$/)) {
        const nm = field(decl, "name")?.text;
        if (nm) names.add(nm);
    }
    return names;
}

function filterOptMapForFile(before, editedPath, sitePath, siteRoot, optMap) {
    if (!optMap?.size || !sitePath || sitePath === editedPath) return optMap;
    const locals = localTsTypeNames(siteRoot);
    const out = new Map();
    for (const [typeName, info] of optMap) {
        if (locals.has(typeName)) continue;
        const resolved = before ? resolveCrossFileDecl(before, sitePath, typeName, { isType: true }) : null;
        if (resolved?.path && resolved.path !== editedPath) continue;
        out.set(typeName, info);
    }
    return out;
}

/** Matches an exact target TS type `T` (or `Readonly<T>`, `Required<T>`, `T | null | undefined`, NEVER `Partial<T>`). */
function matchExactTsType(typeNode, optMap) {
    const cur = unwrapTsType(typeNode);
    if (!cur) return null;
    if (cur.type === "union_type") {
        const nonNull = named(cur).filter((m) => !/^(?:undefined|null|void)$/.test(m.text.trim()));
        return nonNull.length === 1 ? matchExactTsType(nonNull[0], optMap) : null;
    }
    if (cur.type === "generic_type") {
        const gName = field(cur, "name")?.text?.split(".").at(-1) ?? "";
        if (optMap.has(gName)) return [gName, optMap.get(gName)];
        if (gName === "Readonly" || gName === "Required") {
            return matchExactTsType(field(cur, "type_arguments")?.namedChildren?.[0], optMap);
        }
        return null;
    }
    if (cur.type === "type_identifier" || cur.type === "nested_type_identifier") {
        const nm = cur.text.split(".").at(-1);
        return optMap.has(nm) ? [nm, optMap.get(nm)] : null;
    }
    return null;
}

/** Checks one object literal (or ternary of object literals) for omitted newly-required properties. */
function checkOptToReqObjExpr(rawExpr, typeName, info, found) {
    const expr = unwrapExpr(rawExpr);
    if (!expr) return;
    if (expr.type === "ternary_expression") {
        checkOptToReqObjExpr(field(expr, "consequence"), typeName, info, found);
        checkOptToReqObjExpr(field(expr, "alternative"), typeName, info, found);
        return;
    }
    if (expr.type !== "object") return;
    const kids = expr.namedChildren;
    if (kids.some((c) => c.type === "spread_element")) return;
    const has = new Set();
    for (const item of kids) {
        const kNode = field(item, "key") ?? field(item, "name") ?? item;
        if (kNode?.type === "computed_property_name") return;
        const k = nameOf(kNode);
        if (k) has.add(k);
    }
    if (![...info.oldRequired].every((r) => has.has(r))) return;
    const missing = info.newlyRequired.filter((p) => !has.has(p));
    if (missing.length) {
        found.push({ line: lineOf(expr), name: typeName, symbol: typeName, reason: `needs ${quoted(missing)}` });
    }
}

/** Resolves declared parameter type AST nodes plus target file info for a TS call/new expression. */
function tsCallParamTypes(before, file, user, userTree, callNode) {
    const line = lineOf(callNode);
    const isNew = callNode.type === "new_expression";
    const calleeName = (isNew ? field(callNode, "constructor") : field(callNode, "function"))?.text
        ?.split(".")
        .at(-1)
        ?.replace(/<.*$/, "");
    const { evaluator } = before.linker;
    const readParams = (targetRoot, startLine, isCtor) => {
        const declRe = isCtor
            ? /^method_definition$/
            : /^(?:function_declaration|method_definition|arrow_function|function_expression|function_signature)$/;
        for (const fn of within(targetRoot, declRe)) {
            if (startLine && Math.abs(lineOf(fn) - startLine) > 2) continue;
            const fnName = field(fn, "name")?.text;
            if (isCtor && fnName !== "constructor") continue;
            if (!isCtor && calleeName && fnName && fnName !== calleeName) continue;
            return named(field(fn, "parameters"))
                .filter((p) => !(p.type === "required_parameter" && field(p, "pattern")?.type === "this"))
                .map((p) => field(p, "type"));
        }
        return null;
    };
    for (const uses of Object.values(file?.uses ?? {})) {
        for (let i = 0; i < uses.length; i += 3) {
            if (uses[i] !== line) continue;
            const val = evaluator.evaluate(file, uses[i + 2]);
            if (!val?.node || before.linker.isGuess(val, file)) continue;
            let target = val.node;
            if (isNew && target.kind === "class") {
                const ctor = evaluator.memberOfClass({ node: target, isInstance: true }, "constructor");
                if (ctor?.node) target = ctor.node;
            }
            if (!before.files.has(target.path)) continue;
            const targetRoot = before.tree(target.path);
            const start = Number(/\d+/.exec(target.span ?? "")?.[0] ?? 0);
            const pTypes = readParams(targetRoot, start, isNew);
            if (pTypes) return { pTypes, targetPath: target.path, targetRoot };
        }
    }
    if (!isNew && calleeName) {
        const localFns = [...within(userTree, /^function_declaration$/)].filter(
            (f) => field(f, "name")?.text === calleeName,
        );
        if (localFns.length === 1) {
            return {
                pTypes: named(field(localFns[0], "parameters")).map((p) => field(p, "type")),
                targetPath: user,
                targetRoot: userTree,
            };
        }
    }
    return null;
}

/** Matches return type `T` (unwrapping `Promise<T>` when enclosing function is `async`). */
function matchReturnType(encFn, optMap) {
    const ret = field(encFn, "return_type");
    if (!ret) return null;
    const direct = matchExactTsType(ret, optMap);
    if (direct) return direct;
    const cur = unwrapTsType(ret);
    if (
        cur?.type === "generic_type" &&
        field(cur, "name")?.text === "Promise" &&
        /\basync\b/.test(encFn.text.slice(0, 80))
    ) {
        return matchExactTsType(field(cur, "type_arguments")?.namedChildren?.[0], optMap);
    }
    return null;
}

/** Checks cross-file TS var decls, satisfies, returns, arrow bodies, and call args against `optMap`. */
export function checkTsOptToReqUses(before, editedPath, user, file, userTree, optMap) {
    if (!optMap?.size || !userTree) return [];
    const userOptMap = filterOptMapForFile(before, editedPath, user, userTree, optMap);
    const callMapCache = new Map();
    const callMapFor = (targetPath, targetRoot) => {
        if (callMapCache.has(targetPath)) return callMapCache.get(targetPath);
        const filtered =
            targetPath === user ? userOptMap : filterOptMapForFile(before, editedPath, targetPath, targetRoot, optMap);
        callMapCache.set(targetPath, filtered);
        return filtered;
    };
    const found = [];
    for (const cur of within(
        userTree,
        /^(?:variable_declarator|satisfies_expression|return_statement|arrow_function|call_expression|new_expression)$/,
    )) {
        if (cur.type === "variable_declarator") {
            const hit = userOptMap.size ? matchExactTsType(field(cur, "type"), userOptMap) : null;
            if (hit) checkOptToReqObjExpr(field(cur, "value"), hit[0], hit[1], found);
        } else if (cur.type === "satisfies_expression") {
            const hit = userOptMap.size ? matchExactTsType(cur.namedChildren.at(-1), userOptMap) : null;
            if (hit) checkOptToReqObjExpr(cur.namedChildren[0], hit[0], hit[1], found);
        } else if (cur.type === "arrow_function") {
            const body = field(cur, "body");
            const hit =
                userOptMap.size && body && body.type !== "statement_block" ? matchReturnType(cur, userOptMap) : null;
            if (hit) checkOptToReqObjExpr(body, hit[0], hit[1], found);
        } else if (cur.type === "return_statement") {
            if (!userOptMap.size) continue;
            let enc = cur.parent;
            while (
                enc &&
                !/^(?:function_declaration|arrow_function|function_expression|method_definition)$/.test(enc.type)
            ) {
                enc = enc.parent;
            }
            const hit = enc ? matchReturnType(enc, userOptMap) : null;
            if (hit) checkOptToReqObjExpr(cur.namedChildren[0], hit[0], hit[1], found);
        } else if (cur.type === "call_expression" || cur.type === "new_expression") {
            const args = named(field(cur, "arguments"));
            if (!args.some((a) => /^(?:object|ternary_expression)$/.test(unwrapExpr(a)?.type ?? ""))) continue;
            const callInfo = tsCallParamTypes(before, file, user, userTree, cur);
            if (!callInfo) continue;
            const targetOptMap = callMapFor(callInfo.targetPath, callInfo.targetRoot);
            if (!targetOptMap.size) continue;
            for (let i = 0; i < Math.min(args.length, callInfo.pTypes.length); i++) {
                const hit = matchExactTsType(callInfo.pTypes[i], targetOptMap);
                if (hit) checkOptToReqObjExpr(args[i], hit[0], hit[1], found);
            }
        }
    }
    return found;
}

// ---------------------------------------------------------------------------
// Part B: Multi-Overload Removal (TypeScript & Python `@overload`)
// ---------------------------------------------------------------------------

/** Classifies a Python `Literal[...]` type node into literal descriptor(s), or null. */
function classifyPyLiteralType(typeNode) {
    let cur = typeNode;
    while (cur?.type === "type" && cur.namedChildren[0]) cur = cur.namedChildren[0];
    if (!cur) return null;
    const raw = cur.text.replace(/\s+/g, " ").trim();
    const m = /^(?:(?:t|typing|typing_extensions)\.)?Literal\s*\[([\s\S]+)\]$/.exec(raw);
    if (!m) return null;
    const members = [];
    for (const part of m[1].split(",")) {
        const s = part.trim();
        if (!s) continue;
        const sm = /^[rRuU]*(?:"([^"]*)"|'([^']*)')$/.exec(s);
        if (sm) members.push({ kind: "literal", baseKind: "string", value: sm[1] ?? sm[2] ?? "", raw: s });
        else if (/^-?\d+(?:\.\d+)?$/.test(s)) members.push({ kind: "literal", baseKind: "number", value: s, raw: s });
        else if (s === "True" || s === "False")
            members.push({ kind: "literal", baseKind: "boolean", value: s.toLowerCase(), raw: s });
        else if (s === "None") members.push({ kind: "void", raw: "None" });
        else return null;
    }
    if (!members.length) return null;
    return members.length === 1 ? members[0] : { kind: "union", members, raw };
}

/** Classifies an argument literal or expression for overload matching (preserving literal value for TS & Python). */
function classifyOverloadArg(arg, callNode, lang, userTree, callCtx) {
    if (lang === "py") {
        const t = arg.text.trim();
        const sm = /^[rRuU]*(?:"([^"]*)"|'([^']*)')$/.exec(t);
        if (sm) return { kind: "string", literalValue: sm[1] ?? sm[2] ?? "", raw: t };
        if (arg.type === "integer" || arg.type === "float") return { kind: "number", literalValue: t, raw: t };
        if (arg.type === "true" || arg.type === "false")
            return { kind: "boolean", literalValue: t.toLowerCase(), raw: t };
        if (arg.type === "none") return { kind: "void", raw: "None" };
    }
    if (lang === "ts") {
        const lit = tsLiteralKey(arg);
        if (lit !== null) {
            if (lit.startsWith('"')) return { kind: "string", literalValue: JSON.parse(lit), raw: lit };
            if (lit === "true" || lit === "false") return { kind: "boolean", literalValue: lit, raw: lit };
            return { kind: "number", literalValue: lit, raw: lit };
        }
    }
    return typeOfArg(arg, callNode, lang, userTree, callCtx);
}

function classifyOverloadParam(typeNode, lang, root, resolveCtx) {
    if (!typeNode) return null;
    if (lang === "py") {
        const lit = classifyPyLiteralType(typeNode);
        if (lit) return lit;
    }
    return classifyType(typeNode, lang, root, new Set(), resolveCtx);
}

/** Collects overload signature groups `Map<suffix, fnEntry[]>` for TS or Python files. */
function collectOverloadGroups(path, root) {
    const out = new Map();
    if (!root) return out;
    const all = functionsOf(path, root);
    const byKey = new Map();
    for (const fn of all) {
        if (fn.isPropFn) continue;
        let owner = "";
        for (let at = fn.declNode?.parent; at; at = at.parent) {
            if (
                at.type === "class_declaration" ||
                at.type === "class_definition" ||
                at.type === "interface_declaration"
            ) {
                owner = field(at, "name")?.text ?? "";
                break;
            }
        }
        const key = owner ? `${owner}.${fn.name}` : fn.name;
        const list = byKey.get(key) ?? [];
        list.push(fn);
        byKey.set(key, list);
    }
    for (const [key, list] of byKey) {
        const overloads = list.filter((f) => f.isOverloadDecl);
        const impls = list.filter((f) => !f.isOverloadDecl);
        if (overloads.length) out.set(key, { overloads, impls });
        else if (impls.length) out.set(key, { overloads: [], impls });
    }
    return out;
}

/**
 * Detects TS or Python (`@overload`) multi-overload functions/methods that removed at least one overload signature.
 * Returns `Map<suffix, { oldOverloads, surviving, lang }>`.
 */
export function removedOverloadChanges(path, beforeRoot, afterRoot) {
    const lang = langOfPath(path);
    if (!beforeRoot || !afterRoot || (lang !== "ts" && lang !== "py")) return null;
    const oldGroups = collectOverloadGroups(path, beforeRoot);
    const newGroups = collectOverloadGroups(path, afterRoot);
    const out = new Map();
    for (const [key, prev] of oldGroups) {
        if (prev.overloads.length < 2) continue;
        const now = newGroups.get(key);
        if (!now) continue;
        const surviving = now.overloads.length ? now.overloads : now.impls;
        if (!surviving.length || now.overloads.length >= prev.overloads.length) continue;
        out.set(key, { oldOverloads: prev.overloads, surviving, lang });
    }
    return out.size ? out : null;
}

/** Parses positional + keyword args of a TS/Python call node (returning null if spread/splat is present). */
function parseCallArgsForOverload(callNode, lang) {
    const argList = field(callNode, "arguments");
    if (!argList) return null;
    const raw = named(argList);
    const args = [];
    const namedArgs = [];
    const names = [];
    for (const a of raw) {
        if (a.type === "spread_element" || a.type === "list_splat" || a.type === "dictionary_splat") return null;
        if (lang === "py" && a.type === "keyword_argument") {
            const nm = field(a, "name")?.text;
            const val = field(a, "value");
            if (nm && val) {
                names.push(nm);
                namedArgs.push({ name: nm, value: val });
            }
        } else {
            args.push(a);
        }
    }
    return {
        node: callNode,
        args,
        namedArgs,
        names,
        hasSpread: false,
        hasNamedSpread: false,
        isColon: false,
        isLoose: false,
    };
}

/** Checks whether a parsed call matches overload `fn` (returns `null` if compatible, or a rejection reason string). */
function overloadRejectionReason(fn, call, lang, userTree, resolveCtx, callCtx) {
    const arityErr = misfit(fn, call);
    if (arityErr) return arityErr;
    for (let i = 0; i < call.args.length; i++) {
        const param = fn.signature.places[i];
        if (!param?.type) continue;
        const argCls = classifyOverloadArg(call.args[i], call.node, lang, userTree, callCtx);
        if (!argCls || argCls.kind === "open") continue;
        const paramCls = classifyOverloadParam(param.type, lang, fn.root, resolveCtx);
        if (paramCls && paramCls.kind !== "open" && !fitsCategory(argCls, paramCls, lang, callCtx)) {
            const label = param.name ? ` for \`${param.name}\`` : ` for parameter ${i + 1}`;
            return `takes ${paramCls.raw}${label}`;
        }
    }
    const allParams = [...fn.signature.places, ...fn.signature.onlyByName];
    for (const { name, value } of call.namedArgs) {
        const param = allParams.find((p) => p.name === name);
        if (!param?.type) continue;
        const argCls = classifyOverloadArg(value, call.node, lang, userTree, callCtx);
        if (!argCls || argCls.kind === "open") continue;
        const paramCls = classifyOverloadParam(param.type, lang, fn.root, resolveCtx);
        if (paramCls && paramCls.kind !== "open" && !fitsCategory(argCls, paramCls, lang, callCtx)) {
            return `takes ${paramCls.raw} for \`${name}\``;
        }
    }
    return null;
}

/** Checks cross-file call sites in `userTree` against removed multi-overload signatures. */
export function checkRemovedOverloadUses(before, after, path, file, userTree, overloadChanges, callCtx) {
    if (!overloadChanges?.size || !file || !userTree) return [];
    const { evaluator } = before.linker;
    const isPy = /\.pyi?$/.test(path);
    const callRe = isPy ? /^call$/ : /^call_expression$/;
    const bCtx = { project: before, path, depth: 0 };
    const aCtx = { project: after, path, depth: 0 };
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
            const info = overloadChanges.get(suf);
            if (!info) continue;
            const fnName = lastName(suf);
            const dedupe = `${line} ${fnName}`;
            if (seen.has(dedupe)) continue;
            for (const callNode of within(userTree, callRe)) {
                if (lineOf(callNode) !== line) continue;
                const callee = field(callNode, "function")?.text?.split(".").at(-1);
                if (callee !== fnName) continue;
                const parsed = parseCallArgsForOverload(callNode, info.lang);
                if (!parsed) continue;
                const matchedBefore = info.oldOverloads.some(
                    (ov) => !overloadRejectionReason(ov, parsed, info.lang, userTree, bCtx, callCtx),
                );
                if (!matchedBefore) continue;
                const afterReasons = info.surviving.map((ov) =>
                    overloadRejectionReason(ov, parsed, info.lang, userTree, aCtx, callCtx),
                );
                if (afterReasons.every(Boolean)) {
                    seen.add(dedupe);
                    found.push({
                        line,
                        name: fnName,
                        symbol: suf,
                        reason:
                            info.surviving.length === 1
                                ? afterReasons[0]
                                : `no longer matches any of the ${plural(info.surviving.length, "overload")}`,
                    });
                    break;
                }
            }
        }
    }
    return found;
}
