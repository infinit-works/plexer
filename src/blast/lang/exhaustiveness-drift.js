/**
 * Witness-based Rust & TypeScript exhaustiveness drift detectors:
 * 1. Rust `pub enum` (STRICTLY skipping enums with `#[non_exhaustive]` for added variants):
 *    - Added variants break cross-file `match` expressions with no unguarded `_` or catch-all binding arm
 *    - Removed/renamed variants and variant shape changes (unit <-> tuple <-> struct) break cross-file patterns & constructors
 * 2. TypeScript discriminated unions (`export type U = { kind: "a", ... } | { kind: "b", ... }`):
 *    - Added discriminant literals break cross-file `switch (x.kind)` blocks with a `never` exhaustiveness assertion
 *    - Removed discriminant literals break cross-file `case "removed":` branches on `U`
 */
import { field, named } from "../../graph/types/nodes.js";
import { plural } from "../../util/spans.js";
import { resolveCrossFileDecl } from "../project.js";
import { isSameRustCrateUnit, leadingAttributes } from "../rust-cfg.js";
import { GONE } from "../shape-fit.js";
import { tsLiteralKey } from "../ts-fit.js";

const lineOf = (node) => node.startPosition.row + 1;
const nameOf = (node) => node.text.replace(/^["']|["']$/g, "");
const quoted = (names) => names.map((n) => `\`${n}\``).join(", ");

function* within(node, types) {
    if (!node) return;
    if (types.test(node.type)) yield node;
    for (const c of node.namedChildren) yield* within(c, types);
}

// ---------------------------------------------------------------------------
// 1. Rust `pub enum` Exhaustiveness & Variant Removal / Shape Changes
// ---------------------------------------------------------------------------

/** True when a Rust enum has `#[non_exhaustive]` (or `#[cfg_attr(..., non_exhaustive)]`). */
export function isRustNonExhaustiveEnum(lines, enumNode) {
    if (!lines || !enumNode) return false;
    const attrs = leadingAttributes(lines, lineOf(enumNode));
    return /#\[\s*(?:cfg_attr\s*\([^,]+,\s*)?non_exhaustive\b/.test(attrs);
}

function collectRustEnumDefs(root, text) {
    const out = new Map();
    if (!root || !text) return out;
    const lines = text.split("\n");
    for (const item of within(root, /^enum_item$/)) {
        const name = field(item, "name")?.text;
        const body = field(item, "body");
        if (!name || !body) continue;
        const isPub = item.namedChildren.some((c) => c.type === "visibility_modifier");
        const isNonExhaustive = isRustNonExhaustiveEnum(lines, item);
        const variants = new Map();
        for (const v of named(body)) {
            if (v.type !== "enum_variant") continue;
            const vName = field(v, "name")?.text;
            const vBody = field(v, "body");
            if (!vName) continue;
            if (!vBody) {
                variants.set(vName, { kind: "unit", arity: 0, fields: new Set() });
            } else if (vBody.type === "ordered_field_declaration_list") {
                variants.set(vName, { kind: "tuple", arity: named(vBody).length, fields: new Set() });
            } else if (vBody.type === "field_declaration_list") {
                const fields = new Set(
                    named(vBody)
                        .filter((f) => f.type === "field_declaration")
                        .map((f) => field(f, "name")?.text)
                        .filter(Boolean),
                );
                variants.set(vName, { kind: "struct", arity: fields.size, fields });
            }
        }
        out.set(name, { isPub, isNonExhaustive, variants });
    }
    return out;
}

/**
 * Detects Rust `pub enum` added variants (preserving `isNonExhaustive` for same-crate vs cross-crate gating),
 * removed/renamed variants, and variant shape changes (unit <-> tuple <-> struct, tuple arity, struct fields).
 */
export function rustEnumExhaustivenessChanges(beforeRoot, afterRoot, beforeText, afterText) {
    if (!beforeRoot || !afterRoot) return null;
    const oldMap = collectRustEnumDefs(beforeRoot, beforeText);
    const newMap = collectRustEnumDefs(afterRoot, afterText);
    const out = new Map();
    for (const [enumName, now] of newMap) {
        const prev = oldMap.get(enumName);
        if (!prev || !prev.isPub) continue;
        const oldNames = new Set(prev.variants.keys());
        const newNames = new Set(now.variants.keys());
        const added = [...newNames].filter((v) => !oldNames.has(v));
        const removed = new Set([...oldNames].filter((v) => !newNames.has(v)));
        const shapeChanges = new Map();
        for (const [vName, nv] of now.variants) {
            const ov = prev.variants.get(vName);
            if (!ov) continue;
            const kindOrArity = ov.kind !== nv.kind || (ov.kind === "tuple" && ov.arity !== nv.arity);
            const addedFields =
                ov.kind === "struct" && nv.kind === "struct" ? [...nv.fields].filter((f) => !ov.fields.has(f)) : [];
            const removedFields =
                ov.kind === "struct" && nv.kind === "struct" ? [...ov.fields].filter((f) => !nv.fields.has(f)) : [];
            if (kindOrArity || addedFields.length || removedFields.length) {
                shapeChanges.set(vName, {
                    oldKind: ov.kind,
                    newKind: nv.kind,
                    oldArity: ov.arity,
                    newArity: nv.arity,
                    addedFields,
                    removedFields,
                });
            }
        }
        if (added.length || removed.size || shapeChanges.size) {
            out.set(enumName, {
                added,
                isNonExhaustive: now.isNonExhaustive,
                removed,
                shapeChanges,
                oldVariants: oldNames,
                allVariants: new Set([...oldNames, ...newNames]),
            });
        }
    }
    return out.size ? out : null;
}

/** Parses caller `use` declarations to find glob-imported enums and explicitly imported enum variants. */
function collectCallerRustEnumImports(userTree, enumNames) {
    const globEnums = new Set();
    const importedVariants = new Map(); // localIdent -> { enumName, variantName, line }
    for (const stmt of within(userTree, /^use_declaration$/)) {
        const clean = stmt.text.replace(/\/\/[^\n]*/g, "");
        const line = lineOf(stmt);
        for (const eName of enumNames) {
            if (!clean.includes(eName)) continue;
            if (new RegExp(`\\b${eName}::\\*`).test(clean)) globEnums.add(eName);
            const braceM = new RegExp(`\\b${eName}::\\{([^}]+)\\}`).exec(clean);
            if (braceM) {
                for (const raw of braceM[1].split(",")) {
                    const part = raw.trim();
                    if (!part) continue;
                    if (part === "*") {
                        globEnums.add(eName);
                        continue;
                    }
                    const asM = /^([A-Za-z_]\w*)\s+as\s+([A-Za-z_]\w*)$/.exec(part);
                    const orig = asM ? asM[1] : part;
                    const local = asM ? asM[2] : part;
                    if (/^[A-Z]/.test(orig)) importedVariants.set(local, { enumName: eName, variantName: orig, line });
                }
            }
            const singleM = new RegExp(`\\b${eName}::([A-Z][A-Za-z0-9_]*)(?:\\s+as\\s+([A-Za-z_]\\w*))?\\s*;`).exec(
                clean,
            );
            if (singleM) {
                importedVariants.set(singleM[2] ?? singleM[1], { enumName: eName, variantName: singleM[1], line });
            }
        }
    }
    return { globEnums, importedVariants };
}

/** True when a Rust `match_pattern` node has an `if` match guard (`E::A if cond`). */
function hasMatchGuard(matchPat) {
    return Boolean(matchPat?.children?.some((c) => !c.isNamed && c.text === "if"));
}

/** True when a single unguarded pattern atom is a catch-all (`_` or bare binding identifier not matching a variant). */
function isCatchAllPattern(pat, allVariants) {
    if (!pat) return false;
    const t = pat.text.trim();
    if (t === "_" || pat.type === "wildcard_pattern") return true;
    if (pat.type === "or_pattern") return named(pat).some((p) => isCatchAllPattern(p, allVariants));
    if (pat.type === "identifier") return !allVariants.has(pat.text);
    if (pat.type === "mut_pattern" || pat.type === "ref_pattern") {
        const inner = pat.namedChildren[0];
        return inner?.type === "identifier" && !allVariants.has(inner.text);
    }
    return false;
}

/** Extracts all variant names of `enumName` matched by a single `match_pattern` node. */
function variantsInMatchPattern(matchPat, enumName, info, isGlob, importedVariants, before, editedPath, user) {
    const matched = new Set();
    let hasEnumQualifier = false;
    for (const sc of within(matchPat, /^scoped_(?:type_)?identifier$/)) {
        const qualPath = field(sc, "path")?.text ?? "";
        if (qualPath.split("::").at(-1) !== enumName) continue;
        const vName = field(sc, "name")?.text;
        if (!vName || !info.allVariants.has(vName)) continue;
        if (qualPath.includes("::") && before && user) {
            const resolved = resolveCrossFileDecl(before, user, qualPath, { isType: true });
            if (resolved?.path && resolved.path !== editedPath) continue;
        }
        matched.add(vName);
        hasEnumQualifier = true;
    }
    if (hasEnumQualifier || (!isGlob && !importedVariants.size)) return { matched, qualified: hasEnumQualifier };
    const visitPat = (node) => {
        if (!node) return;
        if (node.type === "or_pattern" || node.type === "match_pattern") {
            for (const c of node.namedChildren) visitPat(c);
            return;
        }
        let targetId = null;
        if (node.type === "identifier") targetId = node.text;
        else if (node.type === "tuple_struct_pattern" || node.type === "struct_pattern") {
            const ty = field(node, "type");
            if (ty?.type === "identifier" || ty?.type === "type_identifier") targetId = ty.text;
        }
        if (!targetId) return;
        const imp = importedVariants.get(targetId);
        if (imp?.enumName === enumName) matched.add(imp.variantName);
        else if (isGlob && info.allVariants.has(targetId)) matched.add(targetId);
    };
    visitPat(matchPat);
    return { matched, qualified: false };
}

/** Checks one `match_expression` against newly added variants of `enumName`. */
function checkOneRustMatch(matchExpr, enumName, info, isGlob, importedVariants, found, resolveCtx) {
    const arms = named(field(matchExpr, "body")).filter((a) => a.type === "match_arm");
    if (!arms.length) return;
    const matched = new Set();
    let qualifiedCount = 0;
    let totalPatterns = 0;
    for (const arm of arms) {
        const pat = field(arm, "pattern");
        if (!pat) continue;
        totalPatterns++;
        const guarded = hasMatchGuard(pat);
        const firstChild = pat.namedChildren[0];
        if (
            !guarded &&
            ((pat.namedChildCount === 0 && pat.text.trim() === "_") || isCatchAllPattern(firstChild, info.allVariants))
        ) {
            return;
        }
        const hit = variantsInMatchPattern(
            pat,
            enumName,
            info,
            isGlob,
            importedVariants,
            resolveCtx.before,
            resolveCtx.path,
            resolveCtx.user,
        );
        if (hit.qualified) qualifiedCount++;
        for (const v of hit.matched) matched.add(v);
    }
    if (!matched.size) return;
    if (qualifiedCount === 0 && matched.size < Math.min(2, info.oldVariants.size)) return;
    if (qualifiedCount === 0 && totalPatterns > matched.size + 1) return;
    const missing = info.added.filter((v) => !matched.has(v));
    if (missing.length) {
        found.push({ line: lineOf(matchExpr), name: enumName, symbol: enumName, reason: `needs ${quoted(missing)}` });
    }
}

/** Resolves a Rust variant reference (`E::V` or imported `V`) to `{ enumName, variantName }` or null. */
function resolveVariantRef(node, enumMap, globEnums, importedVariants) {
    if (!node) return null;
    if (node.type === "scoped_identifier" || node.type === "scoped_type_identifier") {
        const eName = field(node, "path")?.text?.split("::").at(-1);
        const vName = field(node, "name")?.text;
        if (eName && vName && enumMap.has(eName)) return { enumName: eName, variantName: vName };
        return null;
    }
    if (node.type === "identifier" || node.type === "type_identifier") {
        const imp = importedVariants.get(node.text);
        if (imp && enumMap.has(imp.enumName)) return { enumName: imp.enumName, variantName: imp.variantName };
        for (const eName of globEnums) {
            if (enumMap.get(eName)?.oldVariants.has(node.text)) return { enumName: eName, variantName: node.text };
        }
    }
    return null;
}

/** Checks removed variants and variant shape changes (unit <-> tuple <-> struct) across patterns & constructors. */
function checkRustVariantRemovalsAndShapes(userTree, enumMap, globEnums, importedVariants, found) {
    for (const [, imp] of importedVariants) {
        const info = enumMap.get(imp.enumName);
        if (info?.removed.has(imp.variantName)) {
            found.push({
                line: imp.line,
                name: imp.variantName,
                symbol: `${imp.enumName}::${imp.variantName}`,
                reason: GONE,
            });
        }
    }
    for (const site of within(
        userTree,
        /^(?:call_expression|tuple_struct_pattern|struct_expression|struct_pattern|scoped_identifier)$/,
    )) {
        const refNode =
            site.type === "call_expression"
                ? field(site, "function")
                : site.type === "struct_expression"
                  ? field(site, "name")
                  : site.type === "scoped_identifier"
                    ? site
                    : field(site, "type");
        const hit = resolveVariantRef(refNode, enumMap, globEnums, importedVariants);
        if (!hit) continue;
        const info = enumMap.get(hit.enumName);
        const sym = `${hit.enumName}::${hit.variantName}`;
        if (info.removed.has(hit.variantName)) {
            if (site.type === "scoped_identifier" && /^(?:use_|scoped_use_)/.test(site.parent?.type ?? "")) continue;
            found.push({ line: lineOf(site), name: hit.variantName, symbol: sym, reason: GONE });
            continue;
        }
        const ch = info.shapeChanges.get(hit.variantName);
        if (!ch) continue;
        checkVariantShapeSite(site, hit.variantName, sym, ch, found);
    }
}

function checkVariantShapeSite(site, vName, sym, ch, found) {
    if (site.type === "call_expression" || site.type === "tuple_struct_pattern") {
        if (ch.newKind !== "tuple") {
            const reason = ch.newKind === "unit" ? "is now a unit variant" : "now requires struct fields";
            found.push({ line: lineOf(site), name: vName, symbol: sym, reason });
            return;
        }
        const args = site.type === "call_expression" ? named(field(site, "arguments")) : site.namedChildren.slice(1);
        const hasRest = site.type === "tuple_struct_pattern" && args.some((a) => a.type === "remaining_field_pattern");
        if (!hasRest && args.length !== ch.newArity) {
            found.push({
                line: lineOf(site),
                name: vName,
                symbol: sym,
                reason: `takes ${plural(ch.newArity, "field")}, not ${args.length}`,
            });
        }
        return;
    }
    if (site.type === "struct_expression" || site.type === "struct_pattern") {
        if (ch.newKind !== "struct") {
            const reason =
                ch.newKind === "unit" ? "is now a unit variant" : `now takes ${plural(ch.newArity, "field")}`;
            found.push({ line: lineOf(site), name: vName, symbol: sym, reason });
        }
        return;
    }
    if (site.type === "scoped_identifier" && ch.oldKind === "unit" && ch.newKind !== "unit") {
        const pType = site.parent?.type ?? "";
        if (
            !/^(?:use_|scoped_use_|call_expression|tuple_struct_pattern|struct_pattern|struct_expression)/.test(pType)
        ) {
            const reason =
                ch.newKind === "tuple" ? `now takes ${plural(ch.newArity, "field")}` : "now requires struct fields";
            found.push({ line: lineOf(site), name: vName, symbol: sym, reason });
        }
    }
}

function localDeclNames(root, declTypeRe) {
    const names = new Set();
    if (!root) return names;
    for (const decl of within(root, declTypeRe)) {
        const nm = field(decl, "name")?.text;
        if (nm) names.add(nm);
    }
    return names;
}

function filterTypeMapForFile(before, editedPath, user, userTree, rawMap, declTypeRe) {
    const locals = localDeclNames(userTree, declTypeRe);
    const out = new Map();
    for (const [name, info] of rawMap) {
        if (locals.has(name)) continue;
        if (before && user) {
            const resolved = resolveCrossFileDecl(before, user, name, { isType: true });
            if (resolved?.path && resolved.path !== editedPath) continue;
        }
        out.set(name, info);
    }
    return out;
}

/** Checks cross-file Rust `match` expressions, patterns, and constructors against `enumMap`. */
export function checkRustEnumExhaustivenessUses(before, path, user, userTree, enumMap) {
    if (!enumMap?.size || !userTree) return [];
    const activeMap = filterTypeMapForFile(before, path, user, userTree, enumMap, /^enum_item$/);
    if (!activeMap.size) return [];
    const found = [];
    const resolveCtx = { before, path, user };
    const { globEnums, importedVariants } = collectCallerRustEnumImports(userTree, new Set(activeMap.keys()));
    const sameCrate = isSameRustCrateUnit(user, path, before?.linker?.repository);
    for (const matchExpr of within(userTree, /^match_expression$/)) {
        for (const [enumName, info] of activeMap) {
            if (info.added.length && (!info.isNonExhaustive || sameCrate)) {
                checkOneRustMatch(
                    matchExpr,
                    enumName,
                    info,
                    globEnums.has(enumName),
                    importedVariants,
                    found,
                    resolveCtx,
                );
            }
        }
    }
    checkRustVariantRemovalsAndShapes(userTree, activeMap, globEnums, importedVariants, found);
    return found;
}

// ---------------------------------------------------------------------------
// 2. TypeScript Discriminated Union Exhaustiveness & Removed-Case Breaks
// ---------------------------------------------------------------------------

function unwrapTsType(node) {
    let cur = node;
    while (cur && /^(?:type_annotation|parenthesized_type|readonly_type)$/.test(cur.type)) cur = cur.namedChildren[0];
    return cur;
}

function flattenTsUnionBranches(typeNode) {
    const cur = unwrapTsType(typeNode);
    if (!cur) return null;
    if (cur.type === "union_type") {
        const flat = (n) => {
            const u = unwrapTsType(n);
            return u?.type === "union_type" ? named(u).flatMap(flat) : u ? [u] : [];
        };
        return flat(cur);
    }
    if (cur.type === "intersection_type") {
        for (const p of named(cur)) {
            const sub = flattenTsUnionBranches(p);
            if (sub && sub.length >= 2) return sub;
        }
    }
    return null;
}

function tsLiteralSet(typeNode) {
    const cur = unwrapTsType(typeNode);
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

function resolveBranchObjectBody(branchNode, root, ctx) {
    const cur = unwrapTsType(branchNode);
    if (!cur) return null;
    if (cur.type === "object_type" || cur.type === "interface_body") return cur;
    if (cur.type === "type_identifier" || cur.type === "nested_type_identifier") {
        const targetName = cur.text.split(".").at(-1);
        for (const decl of within(root, /^(?:interface|type_alias)_declaration$/)) {
            if (field(decl, "name")?.text === targetName) {
                return decl.type === "interface_declaration" ? field(decl, "body") : unwrapTsType(field(decl, "value"));
            }
        }
        if (ctx?.project && ctx.path && (ctx.depth ?? 0) < 2) {
            const hit = resolveCrossFileDecl(ctx.project, ctx.path, targetName, { isType: true });
            if (hit?.root) {
                return resolveBranchObjectBody(cur, hit.root, {
                    project: ctx.project,
                    path: hit.path,
                    depth: (ctx.depth ?? 0) + 1,
                });
            }
        }
    }
    return null;
}

function summarizeDiscriminatedUnion(typeNode, root, ctx) {
    const branches = flattenTsUnionBranches(typeNode);
    if (!branches || branches.length < 2) return null;
    const branchMaps = [];
    for (const b of branches) {
        const body = resolveBranchObjectBody(b, root, ctx);
        if (!body || (body.type !== "object_type" && body.type !== "interface_body")) return null;
        const litProps = new Map();
        for (const m of named(body)) {
            if (m.type !== "property_signature" || m.children.some((c) => c.type === "?")) continue;
            const prop = nameOf(field(m, "name"));
            const lits = tsLiteralSet(field(m, "type"));
            if (prop && lits) litProps.set(prop, lits);
        }
        if (!litProps.size) return null;
        branchMaps.push(litProps);
    }
    const discProps = new Map();
    for (const prop of branchMaps[0].keys()) {
        if (!branchMaps.every((m) => m.has(prop))) continue;
        const tags = new Set();
        for (const m of branchMaps) for (const v of m.get(prop)) tags.add(v);
        discProps.set(prop, tags);
    }
    return discProps.size ? discProps : null;
}

function collectExportedTsTypeAliases(root) {
    const out = new Map();
    if (!root) return out;
    const exportedNames = new Set();
    for (const stmt of root.namedChildren) {
        if (stmt.type !== "export_statement") continue;
        const decl = field(stmt, "declaration");
        if (decl?.type === "type_alias_declaration") {
            const nm = field(decl, "name")?.text;
            if (nm) out.set(nm, field(decl, "value"));
        }
        for (const spec of within(stmt, /^export_specifier$/)) {
            const nm = field(spec, "name")?.text;
            if (nm) exportedNames.add(nm);
        }
    }
    if (exportedNames.size) {
        for (const decl of within(root, /^type_alias_declaration$/)) {
            const nm = field(decl, "name")?.text;
            if (nm && exportedNames.has(nm) && !out.has(nm)) out.set(nm, field(decl, "value"));
        }
    }
    return out;
}

/**
 * Detects exported TS discriminated unions whose discriminant literal set gained or lost literals.
 * Returns `Map<typeName, Map<discProp, { added: Set<string>, removed: Set<string>, oldTags: Set<string> }>>`.
 */
export function tsDiscUnionExhaustivenessChanges(beforeRoot, afterRoot, beforeCtx = null, afterCtx = null) {
    if (!beforeRoot || !afterRoot) return null;
    const oldAliases = collectExportedTsTypeAliases(beforeRoot);
    const newAliases = collectExportedTsTypeAliases(afterRoot);
    const out = new Map();
    for (const [name, afterVal] of newAliases) {
        const beforeVal = oldAliases.get(name);
        if (!beforeVal || !afterVal) continue;
        const oldDisc = summarizeDiscriminatedUnion(beforeVal, beforeRoot, beforeCtx);
        const newDisc = summarizeDiscriminatedUnion(afterVal, afterRoot, afterCtx);
        if (!oldDisc || !newDisc) continue;
        const changes = new Map();
        for (const [prop, oldTags] of oldDisc) {
            const newTags = newDisc.get(prop);
            if (!newTags) continue;
            const added = new Set([...newTags].filter((t) => !oldTags.has(t)));
            const removed = new Set([...oldTags].filter((t) => !newTags.has(t)));
            if (added.size || removed.size) changes.set(prop, { added, removed, oldTags });
        }
        if (changes.size) out.set(name, changes);
    }
    return out.size ? out : null;
}

/** Collects local TS function names whose first parameter has type `never` (e.g. `assertNever(x: never)`). */
function collectNeverHelperNames(userTree) {
    const names = new Set(["assertNever"]);
    for (const fn of within(userTree, /^(?:function_declaration|function_signature|variable_declarator)$/)) {
        const nm = field(fn, "name")?.text;
        const target = fn.type === "variable_declarator" ? field(fn, "value") : fn;
        if (!nm || !target) continue;
        const firstParam = named(field(target, "parameters"))[0];
        const pType = firstParam ? unwrapTsType(field(firstParam, "type")) : null;
        if (pType?.text?.trim() === "never") names.add(nm);
    }
    return names;
}

/** True when `subtree` contains a strict `never` exhaustiveness assertion (`const _: never = ...`, `x satisfies never`, `assertNever(x)`). */
function hasNeverExhaustivenessWitness(subtree, neverHelpers) {
    if (!subtree) return false;
    for (const decl of within(subtree, /^variable_declarator$/)) {
        const t = unwrapTsType(field(decl, "type"));
        if (t?.text?.trim() === "never" && field(decl, "value")) return true;
    }
    for (const sat of within(subtree, /^satisfies_expression$/)) {
        if (unwrapTsType(sat.namedChildren.at(-1))?.text?.trim() === "never") return true;
    }
    for (const call of within(subtree, /^call_expression$/)) {
        const fnName = field(call, "function")?.text?.split(".").at(-1);
        const args = named(field(call, "arguments"));
        if (fnName && neverHelpers.has(fnName) && args.length >= 1) return true;
    }
    return false;
}

/** Resolves the declared TS type name of `expr` at `siteNode`. */
function tsExprTypeName(expr, siteNode, callCtx) {
    let cur = expr;
    while (cur?.type === "parenthesized_expression" || cur?.type === "non_null_expression") cur = cur.namedChildren[0];
    if (!cur) return null;
    if (cur.type === "identifier") {
        for (let scope = siteNode.parent; scope; scope = scope.parent) {
            const params = field(scope, "parameters") ?? field(scope, "parameter");
            if (params) {
                for (const p of params.type === "identifier" ? [params] : named(params)) {
                    const pn = p.type === "identifier" ? p.text : field(p, "pattern")?.text;
                    if (pn === cur.text)
                        return unwrapTsType(field(p, "type"))?.text?.replace(/<.*$/, "").split(".").at(-1) ?? null;
                }
            }
            if (!/^(?:statement_block|program)$/.test(scope.type)) continue;
            for (const stmt of scope.namedChildren) {
                if (stmt.startIndex >= siteNode.startIndex) break;
                const inner = stmt.type === "export_statement" ? stmt.namedChildren[0] : stmt;
                if (inner?.type !== "lexical_declaration" && inner?.type !== "variable_declaration") continue;
                for (const d of inner.namedChildren) {
                    if (d.type === "variable_declarator" && field(d, "name")?.text === cur.text) {
                        const ann = unwrapTsType(field(d, "type"))?.text?.replace(/<.*$/, "").split(".").at(-1);
                        if (ann) return ann;
                    }
                }
            }
        }
    }
    const ev = callCtx?.evalExprType?.(cur, siteNode);
    if (ev?.kind === "nominal" && ev.name) return ev.name;
    if (cur.type === "call_expression") {
        const ret = callCtx?.returnTypeOfCall?.(cur);
        if (ret?.kind === "nominal" && ret.name) return ret.name;
    }
    return null;
}

/** Resolves a destructured or member-alias declarator matching `varName` into `{ objExpr, prop }`. */
function discriminantFromDeclarator(d, varName) {
    if (d.type !== "variable_declarator") return null;
    const pat = field(d, "name");
    const init = field(d, "value");
    if (pat?.type === "identifier" && pat.text === varName && init?.type === "member_expression") {
        const prop = field(init, "property")?.text;
        return prop ? { objExpr: field(init, "object"), prop } : null;
    }
    if (pat?.type !== "object_pattern" || !init) return null;
    for (const item of pat.namedChildren) {
        if (item.type === "shorthand_property_identifier_pattern" && item.text === varName) {
            return { objExpr: init, prop: varName };
        }
        if (item.type === "pair_pattern" && field(item, "value")?.text === varName) {
            const key = field(item, "key")?.text;
            if (key) return { objExpr: init, prop: key };
        }
    }
    return null;
}

/** Extracts `{ objExpr, prop }` from `switch (x.kind)` or `const { kind } = x; switch (kind)`. */
function resolveSwitchedDiscriminant(swStmt) {
    let val = field(swStmt, "value");
    while (val?.type === "parenthesized_expression") val = val.namedChildren[0];
    if (!val) return null;
    if (val.type === "member_expression") {
        const prop = field(val, "property")?.text;
        return prop ? { objExpr: field(val, "object"), prop } : null;
    }
    if (val.type !== "identifier") return null;
    const varName = val.text;
    for (let scope = swStmt.parent; scope; scope = scope.parent) {
        if (scope.type !== "statement_block" && scope.type !== "program") continue;
        for (const stmt of scope.namedChildren) {
            if (stmt.startIndex >= swStmt.startIndex) break;
            const inner = stmt.type === "export_statement" ? stmt.namedChildren[0] : stmt;
            if (inner?.type !== "lexical_declaration" && inner?.type !== "variable_declaration") continue;
            for (const d of inner.namedChildren) {
                const found = discriminantFromDeclarator(d, varName);
                if (found) return found;
            }
        }
    }
    return null;
}

/** Checks if the statement immediately after `swStmt` (when all cases return/throw and no default) asserts `never`. */
function hasTrailingNeverWitness(swStmt, cases, neverHelpers) {
    if (!cases.length) return false;
    const allExit = cases.every((c) => /\b(?:return|throw)\b/.test(c.text));
    if (!allExit) return false;
    const parent = swStmt.parent;
    if (!parent) return false;
    const kids = parent.namedChildren;
    const idx = kids.findIndex((k) => k.id === swStmt.id);
    if (idx < 0 || idx + 1 >= kids.length) return false;
    return hasNeverExhaustivenessWitness(kids[idx + 1], neverHelpers);
}

/** Checks cross-file TS `switch` statements against discriminated-union added/removed discriminant literals. */
export function checkTsDiscUnionSwitchUses(before, path, user, userTree, unionMap, callCtx) {
    if (!unionMap?.size || !userTree) return [];
    const activeMap = filterTypeMapForFile(
        before,
        path,
        user,
        userTree,
        unionMap,
        /^(?:type_alias|interface)_declaration$/,
    );
    if (!activeMap.size) return [];
    const found = [];
    const neverHelpers = collectNeverHelperNames(userTree);
    for (const sw of within(userTree, /^switch_statement$/)) {
        const disc = resolveSwitchedDiscriminant(sw);
        if (!disc?.objExpr) continue;
        const typeName = tsExprTypeName(disc.objExpr, sw, callCtx);
        const propInfo = typeName ? activeMap.get(typeName)?.get(disc.prop) : null;
        if (!propInfo) continue;
        const body = field(sw, "body");
        if (!body) continue;
        const cases = named(body).filter((c) => c.type === "switch_case");
        const defaultClause = named(body).find((c) => c.type === "switch_default") ?? null;
        const casedTags = new Set();
        for (const sc of cases) {
            const lit = tsLiteralKey(field(sc, "value"));
            if (!lit) continue;
            casedTags.add(lit);
            if (propInfo.removed.has(lit)) {
                found.push({
                    line: lineOf(sc),
                    name: lit,
                    symbol: `${typeName}.${disc.prop}`,
                    reason: `no longer accepts ${lit}`,
                });
            }
        }
        if (propInfo.added.size) {
            const missing = [...propInfo.added].filter((t) => !casedTags.has(t));
            const isExhaustive = defaultClause
                ? hasNeverExhaustivenessWitness(defaultClause, neverHelpers)
                : hasTrailingNeverWitness(sw, cases, neverHelpers);
            if (missing.length && isExhaustive) {
                found.push({
                    line: lineOf(sw),
                    name: typeName,
                    symbol: typeName,
                    reason: `needs case ${missing.join(", ")}`,
                });
            }
        }
    }
    return found;
}
