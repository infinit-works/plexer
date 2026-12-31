/**
 * What an edit added to a type that code elsewhere has to add as well: a field in a literal, a member in a class that
 * implements it, or a case in a `match` that names them all.
 */
import { posix } from "node:path";
import { child, field, named } from "../graph/types/nodes.js";
import { plural } from "../util/spans.js";
import { resolveCrossFileDecl } from "./project.js";
import {
    addedRustGenericBounds,
    isRustFieldNewlyHidden,
    isSameRustCrateUnit,
    leadingAttributes,
    narrowedRustStructFields,
    rustConcreteTypeHasTrait,
} from "./rust-cfg.js";
import { classifyType, fitsCategory, isArgTypeBroken, typeOfArg } from "./type-fit.js";
import {
    findReorderedInterfaceLiteralUses,
    genericTypeArity,
    narrowedTsPropTypes,
    removedTsUnionTags,
    reorderedInterfaceMethods,
    tsLiteralKey,
} from "./ts-fit.js";

const nameOf = (node) => node.text.replace(/^["']|["']$/g, "");
const lineOf = (node) => node.startPosition.row + 1;
export const isTypeScript = (path) => /\.[cm]?tsx?$/.test(path);
export const GONE = "is gone";
const quoted = (names) => names.map((name) => `\`${name}\``).join(", ");

/** The type in a declaration, without the colon that belongs to it in some grammars. */
export function writtenType(node) {
    const type = field(node, "type");
    return type?.type === "type_annotation" ? type.namedChildren[0] : type;
}

function* within(node, types) {
    if (!node) return;
    if (types.test(node.type)) yield node;
    for (const child of node.namedChildren) yield* within(child, types);
}

const declared = new WeakMap();
const declaredClasses = new WeakMap();

/** The interfaces and type aliases of a file by name. */
function typesIn(root) {
    if (!declared.has(root))
        declared.set(
            root,
            Map.groupBy(within(root, /^(?:interface|type_alias)_declaration$/), (one) => field(one, "name").text),
        );
    return declared.get(root);
}

/** The class declarations of a file by name. */
function classesIn(root) {
    if (!declaredClasses.has(root))
        declaredClasses.set(
            root,
            Map.groupBy(within(root, /^class_declaration$/), (one) => field(one, "name")?.text ?? ""),
        );
    return declaredClasses.get(root);
}

/** Resolves TS interface/type/class declarations by `name`, falling back across `ctx.project.files` (depth <= 2). */
function resolveTsDecls(root, name, ctx = null, includeClasses = true) {
    const local = [...(typesIn(root).get(name) ?? []), ...(includeClasses ? (classesIn(root).get(name) ?? []) : [])];
    if (local.length) return { decls: local, root, ctx };
    const depth = ctx?.depth ?? 0;
    if (!ctx?.project || !ctx.path || depth >= 2) return null;
    const hit = resolveCrossFileDecl(ctx.project, ctx.path, name, { isType: true });
    if (!hit?.root) return null;
    const cross = [
        ...(typesIn(hit.root).get(hit.name) ?? []),
        ...(includeClasses ? (classesIn(hit.root).get(hit.name) ?? []) : []),
    ];
    if (!cross.length) return null;
    return { decls: cross, root: hit.root, ctx: { project: ctx.project, path: hit.path, depth: depth + 1 } };
}

const TS_BUILTIN_GENERIC_SKIP =
    /^(?:Omit|Pick|Exclude|Extract|Awaited|ReturnType|Parameters|InstanceType|ConstructorParameters|ThisParameterType|OmitThisParameter|NonNullable|Promise|Array|ReadonlyArray|Set|Map|WeakMap|WeakSet|ReadonlyMap|ReadonlySet)$/;

/** The members that a value of a TypeScript type must have, from what its file (and imports up to depth 2) says. */
export function requiredIn(type, root, seen = new Set(), ctx = null) {
    const key = type?.id ?? type;
    if (!type || seen.has(key)) return new Set();
    seen.add(key);
    const all = (parts, r = root, c = ctx) => new Set(parts.flatMap((part) => [...requiredIn(part, r, seen, c)]));
    switch (type.type) {
        case "object_type":
        case "interface_body": {
            const isRequired = (one) =>
                /^(?:property|method)_signature$/.test(one.type) && !one.children.some((token) => token.type === "?");
            return new Set(
                named(type)
                    .filter(isRequired)
                    .map((one) => nameOf(field(one, "name"))),
            );
        }
        case "interface_declaration":
            return all([...named(child(type, "extends_type_clause")), field(type, "body")]);
        case "type_alias_declaration":
            return requiredIn(field(type, "value"), root, seen, ctx);
        case "intersection_type":
        case "parenthesized_type":
            return all(named(type));
        case "generic_type": {
            const gName = field(type, "name")?.text ?? "";
            if (gName === "Required" || gName === "Readonly")
                return requiredIn(field(type, "type_arguments")?.namedChildren?.[0], root, seen, ctx);
            if (gName === "Partial" || gName === "Record" || TS_BUILTIN_GENERIC_SKIP.test(gName)) return new Set();
            const hit = resolveTsDecls(root, gName, ctx, false);
            return hit ? all(hit.decls, hit.root, hit.ctx) : new Set();
        }
        case "type_identifier":
        case "nested_type_identifier": {
            const hit = resolveTsDecls(root, type.text, ctx, false);
            return hit ? all(hit.decls, hit.root, hit.ctx) : new Set();
        }
        default:
            return new Set();
    }
}

/**
 * The members that a TypeScript literal lacks of those that an edit made required. A part such as `...options` can have
 * them.
 */
export function missingIn(literal, old, now) {
    if (literal?.type !== "object" || literal.namedChildren.some(({ type }) => type === "spread_element")) return [];
    const has = new Set(literal.namedChildren.map((one) => nameOf(field(one, "key") ?? field(one, "name") ?? one)));
    return [...old].every((name) => has.has(name)) ? [...now].filter((name) => !has.has(name)) : [];
}

/** The methods of an interface by name, or the fields of a struct and the cases of an enum. */
function membersOf({ files, linker }, path, type) {
    const isIn = ({ id }) => id.startsWith(`${type.id}.`) && !id.slice(type.id.length + 1).includes(".");
    const isMember = ({ kind }) =>
        type.kind === "interface" ? kind === "method" : !/^(?:method|type|constant)$/.test(kind);
    const own = files.get(path).nodes.filter((node) => isMember(node) && isIn(node));
    const fields = Object.keys(linker.evaluator.facts(type)?.fields ?? {})
        .filter((name) => name !== "Self")
        .map((name) => name.replace(/^\./, ""));
    return new Map([...own.map((node) => [node.name.split(".").at(-1), node]), ...fields.map((name) => [name, null])]);
}

/** Whether a member of an interface has code of its own, so that a class does not need it. */
function hasBody({ span }, source) {
    const [start, end] = span.match(/\d+/g).map(Number),
        text = source
            .split("\n")
            .slice(start - 1, end)
            .join("\n");
    return /[{=]/.test(text.slice(text.lastIndexOf(")") + 1)) || /\)[^)]*\{/.test(text);
}

/** Collects public instance property/method names of a TS `class_declaration`, plus `hasSuper` and `hasIndexSig`. */
function tsClassDeclProps(decl) {
    const props = new Set();
    let hasIndexSig = false;
    const heritage = child(decl, "class_heritage");
    const hasSuper = Boolean(heritage && [...within(heritage, /^extends_clause$/)].length > 0);
    const body = field(decl, "body");
    for (const m of named(body)) {
        if (m.type === "index_signature") {
            hasIndexSig = true;
            continue;
        }
        const isRestricted = m.children.some(
            (c) =>
                (c.type === "accessibility_modifier" && /^(?:private|protected)$/.test(c.text)) || c.type === "static",
        );
        if (isRestricted) continue;
        if (m.type === "public_field_definition") {
            const nm = field(m, "name");
            if (nm && nm.type !== "private_property_identifier" && nm.type !== "computed_property_name")
                props.add(nameOf(nm));
        } else if (m.type === "method_definition") {
            const nm = field(m, "name");
            if (nm?.text === "constructor") {
                for (const p of named(field(m, "parameters"))) {
                    const isPub = p.children.some((c) => c.type === "accessibility_modifier" && c.text === "public");
                    const pat = field(p, "pattern");
                    if (isPub && pat?.type === "identifier") props.add(pat.text);
                }
            } else if (nm && nm.type !== "private_property_identifier" && nm.type !== "computed_property_name") {
                props.add(nameOf(nm));
            }
        }
    }
    return { props, hasIndexSig, hasSuper };
}

/** Collects public instance props for TS class `className` in `root` (or imported via `ctx`), or null. */
function tsClassPropSummary(root, className, ctx = null) {
    const local = classesIn(root).get(className) ?? [];
    if (local.length === 1) return tsClassDeclProps(local[0]);
    if (local.length > 1 || !ctx?.project || !ctx.path || (ctx.depth ?? 0) >= 2) return null;
    const hit = resolveCrossFileDecl(ctx.project, ctx.path, className, { isType: true });
    const cross = hit?.root ? (classesIn(hit.root).get(hit.name) ?? []) : [];
    return cross.length === 1 ? tsClassDeclProps(cross[0]) : null;
}

const tsPropsCache = new WeakMap();
const tsProjectPropsCache = new WeakMap();

/** Collects properties and index-signature status from a TS `object_type` or `interface_body`. */
function tsObjectBodyProps(node) {
    const props = new Set();
    let hasIndexSig = false;
    for (const m of named(node)) {
        if (m.type === "index_signature") hasIndexSig = true;
        else if (/^(?:property|method)_signature$/.test(m.type)) {
            const nm = field(m, "name");
            if (nm && nm.type !== "computed_property_name") props.add(nameOf(nm));
        }
    }
    return { props, hasIndexSig };
}

/** Combines multiple TS type sub-parts into one `{ props, hasIndexSig, hasUnknownBase }`. */
function tsMergePropParts(parts, root, seen, baseProps = null, baseIndexSig = false, baseUnknown = false, ctx = null) {
    const props = new Set(baseProps ?? []);
    let hasIndexSig = baseIndexSig;
    let hasUnknownBase = baseUnknown;
    for (const part of parts) {
        const sub = tsPropsOfType(part, root, seen, ctx);
        if (!sub) hasUnknownBase = true;
        else {
            if (sub.hasIndexSig) hasIndexSig = true;
            if (sub.hasUnknownBase) hasUnknownBase = true;
            for (const p of sub.props) props.add(p);
        }
    }
    return { props, hasIndexSig, hasUnknownBase };
}

/** Resolves a named TS interface, type alias, or class in `root` (or imported via `ctx`) with memoization. */
function tsNamedTypeProps(name, root, seen, ctx = null) {
    const cacheHost = ctx?.project ? tsProjectPropsCache : tsPropsCache;
    const cacheOwner = ctx?.project ?? root;
    const cacheKey = ctx?.project ? `${ctx.path ?? ""}#${name}` : name;
    let cache = cacheHost.get(cacheOwner);
    if (!cache) {
        cache = new Map();
        cacheHost.set(cacheOwner, cache);
    }
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    const seenKey = `name:${cacheKey}`;
    if (seen.has(seenKey)) return null;
    seen.add(seenKey);
    const hit = resolveTsDecls(root, name, ctx, true);
    if (!hit?.decls.length) {
        cache.set(cacheKey, null);
        return null;
    }
    const props = new Set();
    let hasIndexSig = false;
    let hasUnknownBase = false;
    for (const decl of hit.decls) {
        const sub = tsPropsOfType(decl, hit.root, seen, hit.ctx);
        if (!sub) {
            cache.set(cacheKey, null);
            return null;
        }
        if (sub.hasIndexSig) hasIndexSig = true;
        if (sub.hasUnknownBase) hasUnknownBase = true;
        for (const p of sub.props) props.add(p);
    }
    const result = { props, hasIndexSig, hasUnknownBase };
    cache.set(cacheKey, result);
    return result;
}

/**
 * Resolves all declared property names (required or optional) of a TS type AST node in `root` (and imports via `ctx`),
 * plus whether it has an index signature (`hasIndexSig`) or unresolvable base (`hasUnknownBase`). Returns null when unknown.
 */
export function tsPropsOfType(typeNode, root, seen = new Set(), ctx = null) {
    if (!typeNode || !root) return null;
    let node = typeNode;
    while (node && /^(?:type_annotation|parenthesized_type|readonly_type)$/.test(node.type))
        node = node.namedChildren[0];
    if (!node || seen.has(node.id) || seen.size > 64) return null;
    seen.add(node.id);
    switch (node.type) {
        case "generic_type": {
            const gName = field(node, "name")?.text ?? "";
            if (/^(?:Partial|Required|Readonly)$/.test(gName))
                return tsPropsOfType(field(node, "type_arguments")?.namedChildren?.[0], root, seen, ctx);
            if (gName === "Record") return { props: new Set(), hasIndexSig: true, hasUnknownBase: false };
            return TS_BUILTIN_GENERIC_SKIP.test(gName) ? null : tsNamedTypeProps(gName, root, seen, ctx);
        }
        case "union_type": {
            const nonNull = named(node).filter((m) => !/^(?:undefined|null|void)$/.test(m.text.trim()));
            return nonNull.length === 1 ? tsPropsOfType(nonNull[0], root, seen, ctx) : null;
        }
        case "object_type":
        case "interface_body":
            return { ...tsObjectBodyProps(node), hasUnknownBase: false };
        case "interface_declaration": {
            const body = tsPropsOfType(field(node, "body"), root, seen, ctx) ?? {
                props: new Set(),
                hasIndexSig: false,
                hasUnknownBase: false,
            };
            const ext = child(node, "extends_type_clause");
            return ext
                ? tsMergePropParts(named(ext), root, seen, body.props, body.hasIndexSig, body.hasUnknownBase, ctx)
                : body;
        }
        case "type_alias_declaration":
            return tsPropsOfType(field(node, "value"), root, seen, ctx);
        case "intersection_type":
            return tsMergePropParts(named(node), root, seen, null, false, false, ctx);
        case "class_declaration": {
            const cls = tsClassDeclProps(node);
            return cls.hasSuper ? null : { props: cls.props, hasIndexSig: cls.hasIndexSig, hasUnknownBase: false };
        }
        case "type_identifier":
        case "nested_type_identifier":
            return tsNamedTypeProps(node.text, root, seen, ctx);
        default:
            return null;
    }
}

/**
 * Returns property key AST nodes (`{ node, name }`) in a fresh TS object literal (no `spread_element`)
 * that appear in `removedProps`.
 */
export function tsFreshObjectLiteralExtraKeys(literal, removedProps) {
    if (!literal || literal.type !== "object" || !removedProps?.length) return [];
    if (literal.namedChildren.some((c) => c.type === "spread_element")) return [];
    const hits = [];
    for (const one of literal.namedChildren) {
        let keyNode = null;
        if (one.type === "pair") keyNode = field(one, "key");
        else if (one.type === "shorthand_property_identifier") keyNode = one;
        else if (one.type === "method_definition") keyNode = field(one, "name");
        if (!keyNode || keyNode.type === "computed_property_name") continue;
        const prop = nameOf(keyNode);
        if (removedProps.includes(prop)) hits.push({ node: keyNode, name: prop });
    }
    return hits;
}

/** All property names (required or optional) declared on a TS interface/type, plus whether it has an index sig. */
function tsTypePropSummary(root, typeName, ctx = null) {
    if (!(typesIn(root).get(typeName)?.length > 0)) return null;
    return tsNamedTypeProps(typeName, root, new Set(), ctx);
}

/** Returns the set of TS interface/type names in `root` that declare an index signature or extend `Record<...>`. */
export function tsIndexSigTypeNames(root, ctx = null) {
    const out = new Set();
    if (!root) return out;
    for (const [name] of typesIn(root)) {
        if (tsTypePropSummary(root, name, ctx)?.hasIndexSig) out.add(name);
    }
    return out;
}

/** True when `propName` on `line` in TS `root` appears only as a key of an object literal that contains a `spread_element`. */
export function isOnlyInTsSpreadLiteral(root, line, propName) {
    if (!root || !line || !propName) return false;
    let inSpreadKey = false;
    let inOtherUse = false;
    const visit = (node) => {
        if (!node || node.startPosition.row + 1 > line || node.endPosition.row + 1 < line) return;
        if (
            node.type === "member_expression" &&
            field(node, "property")?.text === propName &&
            lineOf(field(node, "property")) === line
        ) {
            inOtherUse = true;
            return;
        }
        if (node.type === "object") {
            const hasSpread = node.namedChildren.some((c) => c.type === "spread_element");
            for (const one of node.namedChildren) {
                const key =
                    one.type === "pair"
                        ? field(one, "key")
                        : one.type === "shorthand_property_identifier"
                          ? one
                          : one.type === "method_definition"
                            ? field(one, "name")
                            : null;
                if (key && lineOf(key) === line && nameOf(key) === propName) {
                    if (hasSpread) inSpreadKey = true;
                    else inOtherUse = true;
                }
            }
        }
        for (const c of node.namedChildren) visit(c);
    };
    visit(root);
    return inSpreadKey && !inOtherUse;
}

/** True when an in-project parent type still explicitly declares `name` (does not return true for outside parents). */
function hasProjectMember(evaluator, type, name, seen = new Set()) {
    if (!type?.node || seen.has(type.node.id)) return false;
    seen.add(type.node.id);
    const fields = evaluator.facts(type.node)?.fields ?? {};
    return (
        evaluator.index.members(type.node).some((one) => one.name === name) ||
        Object.hasOwn(fields, name) ||
        Object.hasOwn(fields, `.${name}`) ||
        evaluator.parents(type.node).some((parent) => parent?.node && hasProjectMember(evaluator, parent, name, seen))
    );
}
/** Finds a Rust `struct_item`, `enum_item`, `trait_item`, or `type_item` AST node by `name` in `root`. */
function findRustTypeDecl(root, name, kindRe) {
    if (!root || !name) return null;
    for (const n of within(root, kindRe)) {
        if (field(n, "name")?.text === name) return n;
    }
    return null;
}

/** Extracts Rust `enum_variant` shapes (`unit`, `tuple`, `struct`) from an `enum_item` AST node. */
function rustEnumVariantShapes(enumNode) {
    const out = new Map();
    const list = enumNode && field(enumNode, "body");
    if (!list) return out;
    for (const v of named(list)) {
        if (v.type !== "enum_variant") continue;
        const name = field(v, "name")?.text;
        if (!name) continue;
        const body = field(v, "body");
        if (!body) {
            out.set(name, { kind: "unit", types: [], fields: new Map() });
        } else if (body.type === "ordered_field_declaration_list") {
            const types = named(body).filter(
                (c) => c.type !== "visibility_modifier" && c.type !== "attribute_item" && !/comment/.test(c.type),
            );
            out.set(name, { kind: "tuple", types, fields: new Map() });
        } else if (body.type === "field_declaration_list") {
            const fields = new Map();
            for (const f of named(body)) {
                if (f.type !== "field_declaration") continue;
                const fn = field(f, "name")?.text,
                    ft = field(f, "type");
                if (fn && ft) fields.set(fn, ft);
            }
            out.set(name, { kind: "struct", types: [], fields });
        }
    }
    return out;
}

/** Computes tuple slot-type breaks for one Rust tuple variant (`Variant(A, B)` -> `Variant(C, B)`). */
function rustTupleSlotChanges(prevTypes, nowTypes, env) {
    const { beforeRoot, afterRoot, beforeCtx, afterCtx, typeCtx } = env;
    const slotChanges = [];
    for (let i = 0; i < prevTypes.length; i++) {
        const oldCls = classifyType(prevTypes[i], "rs", beforeRoot, new Set(), beforeCtx);
        const newCls = classifyType(nowTypes[i], "rs", afterRoot, new Set(), afterCtx);
        const changed =
            oldCls &&
            newCls &&
            oldCls.kind !== "open" &&
            newCls.kind !== "open" &&
            oldCls.raw !== newCls.raw &&
            !fitsCategory(oldCls, newCls, "rs", typeCtx);
        if (changed) slotChanges.push({ index: i, oldCls, newCls });
    }
    return slotChanges;
}

/** Computes breaking payload changes for a single Rust enum variant (`prev` -> `now`), or null. */
function diffRustEnumVariant(prev, now, env) {
    if (prev.kind !== now.kind || (prev.kind === "tuple" && prev.types.length !== now.types.length)) {
        return {
            oldKind: prev.kind,
            newKind: now.kind,
            oldArity: prev.types.length,
            newArity: now.types.length,
            slotChanges: [],
            addedFields: [],
            removedFields: [],
        };
    }
    if (prev.kind === "tuple") {
        const slotChanges = rustTupleSlotChanges(prev.types, now.types, env);
        return slotChanges.length
            ? {
                  oldKind: "tuple",
                  newKind: "tuple",
                  oldArity: prev.types.length,
                  newArity: now.types.length,
                  slotChanges,
                  addedFields: [],
                  removedFields: [],
              }
            : null;
    }
    if (prev.kind === "struct") {
        const addedFields = [...now.fields.keys()].filter((k) => !prev.fields.has(k));
        const removedFields = [...prev.fields.keys()].filter((k) => !now.fields.has(k));
        return addedFields.length || removedFields.length
            ? {
                  oldKind: "struct",
                  newKind: "struct",
                  oldArity: 0,
                  newArity: 0,
                  slotChanges: [],
                  addedFields,
                  removedFields,
              }
            : null;
    }
    return null;
}

/** Computes breaking Rust enum variant payload/kind/arity changes between `beforeRoot` and `afterRoot`. */
function rustEnumVariantChanges(beforeRoot, afterRoot, enumName, beforeCtx, afterCtx, typeCtx) {
    const bDecl = findRustTypeDecl(beforeRoot, enumName, /^enum_item$/);
    const aDecl = findRustTypeDecl(afterRoot, enumName, /^enum_item$/);
    if (!bDecl || !aDecl) return null;
    const oldMap = rustEnumVariantShapes(bDecl),
        newMap = rustEnumVariantShapes(aDecl),
        env = { beforeRoot, afterRoot, beforeCtx, afterCtx, typeCtx },
        changes = new Map();
    for (const [vName, now] of newMap) {
        const prev = oldMap.get(vName);
        const diff = prev ? diffRustEnumVariant(prev, now, env) : null;
        if (diff) changes.set(vName, diff);
    }
    return changes.size ? changes : null;
}

/** Extracts Rust method signature info (`selfKind`, `params`, `returnType`, `isAsync`) from a `function_signature_item` or `function_item`. */
function readRustMethodSig(fnNode) {
    const name = field(fnNode, "name")?.text;
    const paramsNode = field(fnNode, "parameters");
    if (!name || !paramsNode) return null;
    const beforeName = fnNode.text.slice(
        0,
        (field(fnNode, "name")?.startIndex ?? fnNode.startIndex) - fnNode.startIndex,
    );
    const isAsync = /\basync\b/.test(beforeName);
    let selfKind = "none";
    const params = [];
    for (const p of named(paramsNode)) {
        if (p.type === "self_parameter") {
            const t = p.text
                .replace(/'\w+\s*/g, "")
                .replace(/\s+/g, " ")
                .trim();
            if (t === "self" || t === "mut self") selfKind = "self";
            else if (t === "&self" || t === "& self") selfKind = "&self";
            else if (t === "&mut self" || t === "& mut self") selfKind = "&mut self";
            else selfKind = "other";
        } else if (p.type === "parameter") {
            params.push(field(p, "type"));
        }
    }
    return { name, selfKind, params, returnType: field(fnNode, "return_type"), isAsync };
}

/** True when a Rust type node references `Self`, associated types (`::`), or any trait generic type param. */
function rustTypeUsesTraitGeneric(typeNode, traitParams) {
    if (!typeNode) return false;
    const text = typeNode.text;
    if (/\bSelf\b/.test(text) || /<[^>]*as\b/.test(text)) return true;
    for (const tp of traitParams) {
        if (new RegExp(`(?<!\\w)${tp}(?!\\w)`).test(text)) return true;
    }
    return false;
}

/** Extracts trait generic parameter names from a `trait_item`. */
function rustTraitParamNames(traitDecl) {
    const out = new Set();
    const tp = field(traitDecl, "type_parameters");
    if (!tp) return out;
    for (const m of tp.text.matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)) out.add(m[1]);
    return out;
}

/** Reads all method signatures declared inside a Rust `trait_item`. */
function readRustTraitMethods(decl) {
    const map = new Map();
    for (const m of named(field(decl, "body"))) {
        if (m.type !== "function_signature_item" && m.type !== "function_item") continue;
        const sig = readRustMethodSig(m);
        if (sig) map.set(sig.name, sig);
    }
    return map;
}

/** True when two non-open Rust type classifications are mutually incompatible for trait method matching. */
function rustTraitTypesDiffer(oldCls, newCls, typeCtx) {
    if (!oldCls || !newCls || oldCls.kind === "open" || newCls.kind === "open" || oldCls.raw === newCls.raw)
        return false;
    return !fitsCategory(oldCls, newCls, "rs", typeCtx) || !fitsCategory(newCls, oldCls, "rs", typeCtx);
}

/** Diffs parameter and return types of a single Rust trait method (`prev` -> `now`), or null if unchanged. */
function diffRustTraitMethod(prev, now, tParams, beforeRoot, afterRoot, beforeCtx, afterCtx, typeCtx) {
    const arityChanged = prev.params.length !== now.params.length;
    const asyncChanged = prev.isAsync !== now.isAsync;
    const selfChanged = prev.selfKind !== now.selfKind && prev.selfKind !== "other" && now.selfKind !== "other";
    const paramChanges = [];
    if (!arityChanged) {
        for (let i = 0; i < prev.params.length; i++) {
            if (rustTypeUsesTraitGeneric(prev.params[i], tParams) || rustTypeUsesTraitGeneric(now.params[i], tParams))
                continue;
            const oldCls = classifyType(prev.params[i], "rs", beforeRoot, new Set(), beforeCtx);
            const newCls = classifyType(now.params[i], "rs", afterRoot, new Set(), afterCtx);
            if (rustTraitTypesDiffer(oldCls, newCls, typeCtx)) paramChanges.push({ index: i, oldCls, newCls });
        }
    }
    let retChange = null;
    if (!rustTypeUsesTraitGeneric(prev.returnType, tParams) && !rustTypeUsesTraitGeneric(now.returnType, tParams)) {
        const oldRet = prev.returnType
            ? classifyType(prev.returnType, "rs", beforeRoot, new Set(), beforeCtx)
            : { kind: "void", raw: "()" };
        const newRet = now.returnType
            ? classifyType(now.returnType, "rs", afterRoot, new Set(), afterCtx)
            : { kind: "void", raw: "()" };
        if (rustTraitTypesDiffer(oldRet, newRet, typeCtx)) retChange = { oldCls: oldRet, newCls: newRet };
    }
    if (!arityChanged && !asyncChanged && !selfChanged && !paramChanges.length && !retChange) return null;
    return { prev, now, arityChanged, asyncChanged, selfChanged, paramChanges, retChange };
}

/** Computes changed method signatures on a Rust `trait_item` between `beforeRoot` and `afterRoot`. */
function rustTraitMethodChanges(beforeRoot, afterRoot, traitName, beforeCtx, afterCtx, typeCtx) {
    const bDecl = findRustTypeDecl(beforeRoot, traitName, /^trait_item$/);
    const aDecl = findRustTypeDecl(afterRoot, traitName, /^trait_item$/);
    if (!bDecl || !aDecl) return null;
    const oldM = readRustTraitMethods(bDecl),
        newM = readRustTraitMethods(aDecl),
        tParams = new Set([...rustTraitParamNames(bDecl), ...rustTraitParamNames(aDecl)]),
        changes = new Map();
    for (const [mName, now] of newM) {
        const prev = oldM.get(mName);
        const diff = prev
            ? diffRustTraitMethod(prev, now, tParams, beforeRoot, afterRoot, beforeCtx, afterCtx, typeCtx)
            : null;
        if (diff) changes.set(mName, diff);
    }
    return changes.size ? changes : null;
}

/** Extracts normalized Go method parameter and return type classifications from a `method_elem` or `method_declaration`. */
function readGoMethodSig(node, root, resolveCtx) {
    const name = field(node, "name")?.text;
    const paramsNode = field(node, "parameters");
    if (!name || !paramsNode) return null;
    const params = [];
    let isVariadic = false;
    for (const p of named(paramsNode)) {
        if (p.type === "variadic_parameter_declaration") {
            isVariadic = true;
            params.push(classifyType(field(p, "type"), "go", root, new Set(), resolveCtx));
        } else if (p.type === "parameter_declaration") {
            const cls = classifyType(field(p, "type"), "go", root, new Set(), resolveCtx);
            const count = Math.max(1, p.childrenForFieldName("name").length);
            for (let i = 0; i < count; i++) params.push(cls);
        }
    }
    const resNode = field(node, "result");
    const returns = [];
    if (resNode) {
        if (resNode.type === "parameter_list") {
            for (const p of named(resNode)) {
                if (p.type !== "parameter_declaration") continue;
                const cls = classifyType(field(p, "type"), "go", root, new Set(), resolveCtx);
                const count = Math.max(1, p.childrenForFieldName("name").length);
                for (let i = 0; i < count; i++) returns.push(cls);
            }
        } else {
            returns.push(classifyType(resNode, "go", root, new Set(), resolveCtx));
        }
    }
    return { name, params, isVariadic, returns, line: lineOf(node) };
}

const GO_EXPLICIT_ANY_RE = /^(?:any|interface\s*\{\s*\})$/;
const normGoPrim = (raw) => (raw === "byte" ? "uint8" : raw === "rune" ? "int32" : raw);

/** True when two Go classified type descriptors could represent the same Go type (conservative on unknowns). */
function goTypesMatch(a, b) {
    if (!a || !b) return true;
    if (normGoPrim(a.raw) === normGoPrim(b.raw)) return true;
    if (a.kind === "open" && b.kind === "open") return true;
    if (a.kind === "open") return !GO_EXPLICIT_ANY_RE.test(a.raw ?? "");
    if (b.kind === "open") return !GO_EXPLICIT_ANY_RE.test(b.raw ?? "");
    if (a.kind !== b.kind) return false;
    if (a.kind === "nominal") return a.name === b.name && Boolean(a.isPointer) === Boolean(b.isPointer);
    if (a.kind === "list") return goTypesMatch(a.elem, b.elem);
    if (a.kind === "function" || a.kind === "map" || a.kind === "channel") return true;
    return normGoPrim(a.raw) === normGoPrim(b.raw);
}

/** True when two Go method signatures match in arity, variadic flag, param types, and return types. */
function goMethodSigsMatch(a, b) {
    if (!a || !b) return true;
    if (a.isVariadic !== b.isVariadic || a.params.length !== b.params.length || a.returns.length !== b.returns.length)
        return false;
    return (
        a.params.every((p, i) => goTypesMatch(p, b.params[i])) &&
        a.returns.every((r, i) => goTypesMatch(r, b.returns[i]))
    );
}

/** Computes Go interface method signature/return-type changes for `ifaceName`. */
function goIfaceMethodChanges(beforeRoot, afterRoot, ifaceName, beforeCtx, afterCtx) {
    const read = (root, ctx) => {
        const map = new Map();
        if (!root) return map;
        for (const spec of within(root, /^type_spec$/)) {
            if (field(spec, "name")?.text !== ifaceName) continue;
            const iface = field(spec, "type");
            if (iface?.type !== "interface_type") continue;
            for (const m of named(iface)) {
                if (m.type !== "method_elem") continue;
                const sig = readGoMethodSig(m, root, ctx);
                if (sig) map.set(sig.name, sig);
            }
        }
        return map;
    };
    const oldM = read(beforeRoot, beforeCtx),
        newM = read(afterRoot, afterCtx),
        changes = new Map();
    for (const [mName, now] of newM) {
        const prev = oldM.get(mName);
        if (prev && !goMethodSigsMatch(prev, now)) changes.set(mName, { prev, now });
    }
    return changes.size ? { changes, totalMethods: oldM.size } : null;
}

/** Extracts Go struct fields `[{ name, typeNode, cls, exported }]` for every `struct_type` in `root`. */
function collectGoStructFields(root, resolveCtx) {
    const out = new Map();
    if (!root) return out;
    for (const spec of within(root, /^type_spec$/)) {
        const name = field(spec, "name")?.text;
        const st = field(spec, "type");
        if (!name || st?.type !== "struct_type") continue;
        const list = child(st, "field_declaration_list");
        const fields = [];
        for (const f of named(list)) {
            if (f.type !== "field_declaration") continue;
            const fType = field(f, "type");
            const names = f.childrenForFieldName("name");
            if (!fType || !names.length) continue;
            const cls = classifyType(fType, "go", root, new Set(), resolveCtx);
            for (const fn of names) {
                fields.push({
                    name: fn.text,
                    typeNode: fType,
                    typeText: fType.text.replace(/\s+/g, " ").trim(),
                    cls,
                    exported: /^[A-Z]/.test(fn.text),
                });
            }
        }
        if (fields.length) out.set(name, fields);
    }
    return out;
}

/**
 * Finds Go struct fields whose types changed incompatibly (`Map<structName, { fieldMap, oldOrder }>`).
 * Exported for both struct literal checks (`shape-fit.js`) and `s.Field = val` assignment checks (`broken-uses.js`).
 */
export function goStructFieldTypeChanges(beforeRoot, afterRoot, beforeCtx = null, afterCtx = null) {
    const oldMap = collectGoStructFields(beforeRoot, beforeCtx);
    const newMap = collectGoStructFields(afterRoot, afterCtx);
    const out = new Map();
    for (const [sName, newFields] of newMap) {
        const oldFields = oldMap.get(sName);
        if (!oldFields) continue;
        const oldByName = new Map(oldFields.map((f) => [f.name, f]));
        const fieldMap = new Map();
        for (const nf of newFields) {
            const of = oldByName.get(nf.name);
            if (!of || !of.cls || !nf.cls || of.cls.kind === "open" || nf.cls.kind === "open") continue;
            if (of.cls.raw === nf.cls.raw || fitsCategory(of.cls, nf.cls, "go")) continue;
            fieldMap.set(nf.name, {
                oldCls: of.cls,
                newCls: nf.cls,
                oldRaw: of.typeText,
                newRaw: nf.typeText,
                exported: nf.exported,
            });
        }
        if (fieldMap.size) out.set(sName, { fieldMap, oldOrder: oldFields.map((f) => f.name) });
    }
    return out;
}

/** Extracts Python `TypedDict` field schemas (`Map<className, { all: Set, required: Set }>`). */
function collectPyTypedDicts(root) {
    const out = new Map();
    if (!root) return out;
    for (const cls of within(root, /^class_definition$/)) {
        const name = field(cls, "name")?.text;
        const supers = named(field(cls, "superclasses"));
        const isTd = supers.some((s) => /^(?:(?:t|typing|typing_extensions)\.)?TypedDict$/.test(s.text.trim()));
        if (!name || !isTd) continue;
        const totalFalse = supers.some((s) => s.type === "keyword_argument" && /\btotal\s*=\s*False\b/.test(s.text));
        const all = new Set(),
            required = new Set();
        for (const stmt of field(cls, "body")?.namedChildren ?? []) {
            if (stmt.type !== "expression_statement" || stmt.namedChildren[0]?.type !== "assignment") continue;
            const asgn = stmt.namedChildren[0];
            const lhs = field(asgn, "left"),
                typeNode = field(asgn, "type");
            if (lhs?.type !== "identifier" || !typeNode) continue;
            const tText = typeNode.text.trim();
            all.add(lhs.text);
            const isReq = /\bNotRequired\s*\[/.test(tText) ? false : /\bRequired\s*\[/.test(tText) ? true : !totalFalse;
            if (isReq) required.add(lhs.text);
        }
        if (all.size) out.set(name, { all, required });
    }
    return out;
}

/** Finds Python `TypedDict` newly required keys and removed keys (`Map<className, { addedRequired, oldRequired, removed }>`). */
export function pyTypedDictChanges(beforeRoot, afterRoot) {
    const oldMap = collectPyTypedDicts(beforeRoot),
        newMap = collectPyTypedDicts(afterRoot),
        out = new Map();
    for (const [name, now] of newMap) {
        const prev = oldMap.get(name);
        if (!prev) continue;
        const addedRequired = [...now.required].filter((k) => !prev.required.has(k));
        const removed = [...prev.all].filter((k) => !now.all.has(k));
        if (addedRequired.length || removed.length) {
            out.set(name, { addedRequired, oldRequired: prev.required, removed });
        }
    }
    return out;
}

/** Builds the `changedTypes` record for a changed `class` node, or null if nothing relevant changed. */
function changedClassTypeEntry(
    node,
    now,
    { isTs, beforeRoot, afterRoot, beforeCtx, afterCtx, after, pyTdChanges },
    arity,
) {
    let removedLookupProps = [];
    if (isTs) {
        const oldSum = tsClassPropSummary(beforeRoot, node.name, beforeCtx);
        const newSum = tsClassPropSummary(afterRoot, node.name, afterCtx);
        if (oldSum && newSum && !newSum.hasSuper && !newSum.hasIndexSig) {
            removedLookupProps = [...oldSum.props].filter(
                (p) => !newSum.props.has(p) && !hasProjectMember(after.linker.evaluator, { node: now }, p),
            );
        }
    }
    const pyTypedDict = pyTdChanges?.get(node.name) ?? null;
    if (!arity.changed && !removedLookupProps.length && !pyTypedDict) return null;
    return {
        node,
        required: null,
        added: [],
        removed: [],
        members: [],
        count: 0,
        oldArity: arity.changed ? arity.oldArity : null,
        newArity: arity.changed ? arity.newArity : null,
        reordered: [],
        removedLookupProps,
        hasIndexSig: false,
        hasUnknownBase: false,
        pyTypedDict,
    };
}

/** Computes TS lookup-property removal summary for a changed TS interface or type alias. */
function tsRemovedPropInfo(node, now, { isTs, beforeRoot, afterRoot, beforeCtx, afterCtx, after }) {
    if (!isTs || (node.kind !== "interface" && node.kind !== "type")) {
        return { removedLookupProps: [], hasIndexSig: false, hasUnknownBase: false };
    }
    const oldSum = tsTypePropSummary(beforeRoot, node.name, beforeCtx);
    const newSum = tsTypePropSummary(afterRoot, node.name, afterCtx);
    if (!oldSum || !newSum) return { removedLookupProps: [], hasIndexSig: false, hasUnknownBase: false };
    return {
        removedLookupProps: [...oldSum.props].filter(
            (p) => !newSum.props.has(p) && !hasProjectMember(after.linker.evaluator, { node: now }, p),
        ),
        hasIndexSig: newSum.hasIndexSig,
        hasUnknownBase: newSum.hasUnknownBase,
    };
}

/** Computes language-specific extra shape changes (Rust/Go/TS) for a changed non-class type node. */
function languageTypeExtras(node, env) {
    const {
        isTs,
        isRust,
        isGo,
        beforeRoot,
        afterRoot,
        beforeCtx,
        afterCtx,
        typeCtx,
        narrowedRust,
        goStructChanges,
        narrowedTs,
        removedUnions,
    } = env;
    return {
        reordered:
            isTs && node.kind === "interface"
                ? reorderedInterfaceMethods(beforeRoot, afterRoot, node.name, classifyType, fitsCategory)
                : [],
        rustEnumVariants:
            isRust && node.kind === "enum"
                ? rustEnumVariantChanges(beforeRoot, afterRoot, node.name, beforeCtx, afterCtx, typeCtx)
                : null,
        rustTraitMethods:
            isRust && node.kind === "interface"
                ? rustTraitMethodChanges(beforeRoot, afterRoot, node.name, beforeCtx, afterCtx, typeCtx)
                : null,
        rustAddedBounds: isRust
            ? addedRustGenericBounds(
                  findRustTypeDecl(beforeRoot, node.name, /^(?:struct|enum|trait|type)_item$/),
                  findRustTypeDecl(afterRoot, node.name, /^(?:struct|enum|trait|type)_item$/),
              )
            : [],
        rustHiddenFields: isRust && node.kind === "struct" ? (narrowedRust?.get(node.name) ?? null) : null,
        goIfaceMethods:
            isGo && node.kind === "interface"
                ? goIfaceMethodChanges(beforeRoot, afterRoot, node.name, beforeCtx, afterCtx)
                : null,
        goStructFields: isGo && node.kind === "struct" ? (goStructChanges?.get(node.name) ?? null) : null,
        tsNarrowedProps: isTs ? (narrowedTs?.get(node.name) ?? null) : null,
        tsUnionRemoved: isTs ? (removedUnions?.get(node.name) ?? null) : null,
    };
}

/** True when a non-class changed-type entry has at least one reportable shape change. */
function hasNonClassTypeChange(entry, arityChanged) {
    return Boolean(
        entry.added.length ||
            (entry.removed.length && entry.node.kind === "struct") ||
            arityChanged ||
            entry.reordered.length ||
            entry.removedLookupProps.length ||
            entry.rustEnumVariants ||
            entry.rustTraitMethods ||
            entry.rustAddedBounds.length ||
            entry.rustHiddenFields ||
            entry.goIfaceMethods ||
            entry.goStructFields ||
            entry.tsNarrowedProps ||
            entry.tsUnionRemoved,
    );
}

/** Builds the `changedTypes` record for a changed non-class type node, or null if nothing relevant changed. */
function changedNonClassTypeEntry(node, now, env, arity) {
    const { before, after, path, texts, isTs, beforeCtx, afterCtx } = env;
    const members = [before, after].map((project) => membersOf(project, path, project.linker.repository.node(node.id)));
    const isNeeded = (name, member) =>
        node.kind === "interface" ? member && !hasBody(member, texts[1]) : node.kind !== "type";
    const requiredBy = (project, ctx) =>
        requiredIn({ type: "type_identifier", text: node.name }, project.tree(path), new Set(), ctx);
    const required = isTs && node.kind !== "enum" ? [requiredBy(before, beforeCtx), requiredBy(after, afterCtx)] : null;
    const [had, has] = required ?? members;
    const isNonExhaustiveRustEnum =
        env.isRust &&
        node.kind === "enum" &&
        (() => {
            const decl = findRustTypeDecl(env.afterRoot, node.name, /^enum_item$/);
            return Boolean(
                decl &&
                    /#\[\s*(?:cfg_attr\s*\([^,]+,\s*)?non_exhaustive\b/.test(
                        leadingAttributes(texts[1].split("\n"), lineOf(decl)),
                    ),
            );
        })();
    const added = [...has.keys()].filter(
        (name) => !had.has(name) && (required || isNeeded(name, members[1].get(name))),
    );
    const removed = [...members[0].keys()].filter((name) => !members[1].has(name));
    const entry = {
        node,
        required,
        added,
        isNonExhaustiveRustEnum,
        removed,
        members: [...members[0].keys()],
        count: members[1].size,
        oldArity: arity.changed ? arity.oldArity : null,
        newArity: arity.changed ? arity.newArity : null,
        ...tsRemovedPropInfo(node, now, env),
        ...languageTypeExtras(node, env),
    };
    return hasNonClassTypeChange(entry, arity.changed) ? entry : null;
}

/** The types of a file whose members changed for code elsewhere, as `{ node, added, removed, … }`. */
export function changedTypes(before, after, path, texts, names, typeCtx = null) {
    const isTs = isTypeScript(path),
        isRust = path.endsWith(".rs"),
        isGo = path.endsWith(".go"),
        isPy = /\.pyi?$/.test(path),
        beforeRoot = before.tree(path),
        afterRoot = after.tree(path),
        beforeCtx = { project: before, path, depth: 0 },
        afterCtx = { project: after, path, depth: 0 };
    const env = {
        before,
        after,
        path,
        texts,
        isTs,
        isRust,
        isGo,
        beforeRoot,
        afterRoot,
        beforeCtx,
        afterCtx,
        typeCtx,
        narrowedTs: isTs
            ? narrowedTsPropTypes(beforeRoot, afterRoot, beforeCtx, afterCtx, classifyType, fitsCategory)
            : null,
        removedUnions: isTs ? removedTsUnionTags(beforeRoot, afterRoot, beforeCtx, afterCtx) : null,
        narrowedRust: isRust ? narrowedRustStructFields(beforeRoot, afterRoot) : null,
        goStructChanges: isGo ? goStructFieldTypeChanges(beforeRoot, afterRoot, beforeCtx, afterCtx) : null,
        pyTdChanges: isPy ? pyTypedDictChanges(beforeRoot, afterRoot) : null,
    };
    const isChanged = (suffix) => [...names].some((name) => name === suffix || name.startsWith(`${suffix}.`));
    const found = [];
    for (const node of before.files.get(path).nodes) {
        const now = after.linker.repository.node(node.id);
        if (!/^(?:interface|struct|enum|type|class)$/.test(node.kind) || now?.kind !== node.kind) continue;
        if (!isChanged(node.id.slice(path.length + 1))) continue;
        const oldArity = isTs || isRust ? genericTypeArity(beforeRoot, node.name, isRust) : null;
        const newArity = isTs || isRust ? genericTypeArity(afterRoot, node.name, isRust) : null;
        const arity = {
            oldArity,
            newArity,
            changed: Boolean(oldArity && newArity && (newArity.min > oldArity.min || newArity.max < oldArity.max)),
        };
        const entry =
            node.kind === "class"
                ? changedClassTypeEntry(node, now, env, arity)
                : changedNonClassTypeEntry(node, now, env, arity);
        if (entry) found.push(entry);
    }
    return found;
}

/** Whether a class has a member itself or from a parent other than this one. A parent from outside can have it. */
function hasMember(evaluator, type, name, except, seen = new Set()) {
    if (!type?.node) return true;
    if (type.node.id === except || seen.has(type.node.id)) return false;
    seen.add(type.node.id);
    const fields = evaluator.facts(type.node)?.fields ?? {};
    return (
        evaluator.index.members(type.node).some((one) => one.name === name) ||
        Object.hasOwn(fields, name) ||
        Object.hasOwn(fields, `.${name}`) ||
        evaluator.parents(type.node).some((parent) => hasMember(evaluator, parent, name, except, seen))
    );
}

/** What a literal or exhaustive pattern of the type at this place in the code lacks. */
function lackingLiteral(node, { node: type, required, added, members, count }) {
    if (node.type === "struct_expression") {
        const parts = named(field(node, "body"));
        const has = new Set(parts.map((part) => (field(part, "field") ?? part).text));
        return parts.some((part) => part.type === "base_field_initializer") || !members.every((name) => has.has(name))
            ? []
            : added.filter((name) => !has.has(name));
    }
    if (node.type === "struct_pattern") {
        const parts = node.namedChildren;
        if (parts.some((part) => part.type === "remaining_field_pattern")) return [];
        const has = new Set(
            parts
                .filter((part) => part.type === "field_pattern")
                .map((part) => field(part, "name")?.text)
                .filter(Boolean),
        );
        return !members.every((name) => has.has(name)) ? [] : added.filter((name) => !has.has(name));
    }
    if (node.type === "composite_literal") {
        const parts = named(field(node, "body"));
        return type.kind === "struct" &&
            parts.length === members.length &&
            count > parts.length &&
            parts.every((part) => part.type === "literal_element")
            ? added
            : [];
    }
    return required ? missingIn(field(node, "value") ?? node.namedChildren[0], ...required) : [];
}

/** The cases that a `match` lacks when it names all others and has none for the rest. */
function lackingCases(node, { node: type, added, members }) {
    const patterns = named(field(node, "body"))
            .map((arm) => field(arm, "pattern"))
            .filter(Boolean),
        names = new Set();
    for (const pattern of patterns) {
        const cases = [...within(pattern, /^scoped_(?:type_)?identifier$/)].filter(
            (one) => field(one, "path")?.text.split("::").at(-1) === type.name,
        );
        if (!cases.length) return [];
        for (const one of cases) names.add(field(one, "name").text);
    }
    return members.every((name) => names.has(name)) ? added.filter((name) => !names.has(name)) : [];
}

const LITERALS = /^(?:struct_expression|struct_pattern|composite_literal|variable_declarator|satisfies_expression)$/;
const typeIn = (node) =>
    node.type === "struct_expression"
        ? field(node, "name")
        : node.type === "struct_pattern"
          ? field(node, "type")
          : (writtenType(node) ?? node.namedChildren.at(-1));

/** The fields that a literal still has and its type has not. */
function extraFields(node, removed) {
    const names = [...within(node, /^(?:shorthand_)?field_initializer$|^keyed_element$/)].map(
        (one) => field(one, "field") ?? field(one, "key") ?? one,
    );
    return names.filter((one) => removed.includes(one.text));
}

/** Direct `field_pattern` names of a Rust `struct_pattern` that are in `removed`. */
function extraPatternFields(structPat, removed) {
    const hits = [];
    for (const one of structPat.namedChildren) {
        if (one.type !== "field_pattern") continue;
        const nm = field(one, "name");
        if (nm && removed.includes(nm.text)) hits.push(nm);
    }
    return hits;
}

/** Unwraps `parenthesized_expression` nodes around an expression. */
function unwrapParens(node) {
    let cur = node;
    while (cur?.type === "parenthesized_expression") cur = cur.namedChildren[0];
    return cur;
}

/** Enclosing `class_declaration` id for `node`, or null. */
function enclosingClassId(node) {
    for (let at = node.parent; at; at = at.parent) {
        if (at.type === "class_declaration") return at.id;
    }
    return null;
}

/** Collects caller-file `function_declaration`s (bare calls) and `method_definition`s (`this.m(...)`) typed as target. */
function collectLocalTsTypedParams(userTree, matchesTarget) {
    const localFnParams = new Map(),
        fnCounts = new Map(),
        classMethodParams = new Map(),
        classMethodCounts = new Map();
    for (const fn of within(userTree, /^(?:function_declaration|method_definition)$/)) {
        const fnName = field(fn, "name")?.text;
        if (!fnName) continue;
        const params = named(field(fn, "parameters")).filter(
            (p) => !(p.type === "required_parameter" && field(p, "pattern")?.type === "this"),
        );
        const matched = [];
        for (let i = 0; i < params.length; i++) if (matchesTarget(field(params[i], "type"))) matched.push(i);
        if (fn.type === "function_declaration") {
            fnCounts.set(fnName, (fnCounts.get(fnName) ?? 0) + 1);
            if (matched.length) localFnParams.set(fnName, new Set(matched));
        } else {
            const clsId = enclosingClassId(fn);
            if (clsId === null) continue;
            const cKey = `${clsId}:${fnName}`;
            classMethodCounts.set(cKey, (classMethodCounts.get(cKey) ?? 0) + 1);
            if (matched.length) classMethodParams.set(cKey, new Set(matched));
        }
    }
    return { localFnParams, fnCounts, classMethodParams, classMethodCounts };
}

/** Returns matching parameter indices for a TS call expression when it targets a unique local fn or same-class `this.m`. */
function matchedLocalTsCallParamIndices(callNode, { localFnParams, fnCounts, classMethodParams, classMethodCounts }) {
    const fnExpr = field(callNode, "function");
    if (fnExpr?.type === "identifier" && fnCounts.get(fnExpr.text) === 1) return localFnParams.get(fnExpr.text) ?? null;
    if (fnExpr?.type === "member_expression" && field(fnExpr, "object")?.type === "this") {
        const mName = field(fnExpr, "property")?.text;
        const clsId = mName ? enclosingClassId(callNode) : null;
        const cKey = clsId !== null ? `${clsId}:${mName}` : null;
        if (cKey && classMethodCounts.get(cKey) === 1) return classMethodParams.get(cKey) ?? null;
    }
    return null;
}

/** Checks TS fresh object literals (`const x: T = {...}`, `{...} satisfies T`, `return {...}`, typed param args) for removed excess props. */
function checkTsExcessLiteralUses(
    userTree,
    node,
    { removedLookupProps, hasIndexSig, hasUnknownBase },
    lines,
    isWritten,
    found,
) {
    if (!removedLookupProps?.length || hasIndexSig || hasUnknownBase) return;
    const removed = removedLookupProps.filter((p) => !isWritten(p, node.name));
    if (!removed.length) return;

    const matchesTarget = (typeNode, allowPromise = false) => {
        let cur = typeNode;
        while (cur && /^(?:type_annotation|parenthesized_type|readonly_type)$/.test(cur.type))
            cur = cur.namedChildren[0];
        if (!cur) return false;
        if (cur.type === "union_type") {
            const nonNull = named(cur).filter((m) => !/^(?:undefined|null|void)$/.test(m.text.trim()));
            return nonNull.length === 1 && matchesTarget(nonNull[0], allowPromise);
        }
        if (cur.type === "generic_type") {
            const gName = field(cur, "name")?.text ?? "";
            if (/^(?:Partial|Required|Readonly)$/.test(gName) || (allowPromise && gName === "Promise")) {
                return matchesTarget(field(cur, "type_arguments")?.namedChildren?.[0], false);
            }
            return gName.split(".").at(-1) === node.name && lines.has(lineOf(cur));
        }
        return (
            (cur.type === "type_identifier" || cur.type === "nested_type_identifier") &&
            cur.text.split(".").at(-1) === node.name &&
            lines.has(lineOf(cur))
        );
    };

    const reportObj = (expr) => {
        const obj = unwrapParens(expr);
        for (const { node: keyNode, name } of tsFreshObjectLiteralExtraKeys(obj, removed)) {
            found.push({ line: lineOf(keyNode), name, symbol: `${node.name}.${name}`, reason: GONE });
        }
    };

    const reportPattern = (pat) => {
        if (pat?.type !== "object_pattern") return;
        for (const item of pat.namedChildren) {
            let keyNode = null;
            if (item.type === "shorthand_property_identifier_pattern") keyNode = item;
            else if (item.type === "pair_pattern") keyNode = field(item, "key");
            else if (item.type === "object_assignment_pattern") keyNode = field(item, "left");
            if (!keyNode || keyNode.type === "computed_property_name") continue;
            const name = nameOf(keyNode);
            if (removed.includes(name))
                found.push({ line: lineOf(keyNode), name, symbol: `${node.name}.${name}`, reason: GONE });
        }
    };

    const isAsyncFn = (fnNode) =>
        /\basync\b/.test(
            fnNode.text.slice(0, (field(fnNode, "body")?.startIndex ?? fnNode.endIndex) - fnNode.startIndex),
        );

    const localCalls = collectLocalTsTypedParams(userTree, matchesTarget);

    for (const cur of within(
        userTree,
        /^(?:variable_declarator|required_parameter|optional_parameter|satisfies_expression|return_statement|arrow_function|call_expression)$/,
    )) {
        if (cur.type === "variable_declarator") {
            if (matchesTarget(field(cur, "type"))) {
                reportObj(field(cur, "value"));
                reportPattern(field(cur, "name"));
            }
        } else if (cur.type === "required_parameter" || cur.type === "optional_parameter") {
            if (matchesTarget(field(cur, "type"))) reportPattern(field(cur, "pattern"));
        } else if (cur.type === "satisfies_expression") {
            if (matchesTarget(cur.namedChildren.at(-1))) reportObj(cur.namedChildren[0]);
        } else if (cur.type === "arrow_function") {
            const body = field(cur, "body");
            if (body && body.type !== "statement_block" && matchesTarget(field(cur, "return_type"), isAsyncFn(cur)))
                reportObj(body);
        } else if (cur.type === "return_statement") {
            let enc = cur.parent;
            while (
                enc &&
                !/^(?:function_declaration|arrow_function|function_expression|method_definition)$/.test(enc.type)
            )
                enc = enc.parent;
            if (enc && matchesTarget(field(enc, "return_type"), isAsyncFn(enc))) reportObj(cur.namedChildren[0]);
        } else if (cur.type === "call_expression") {
            const idxs = matchedLocalTsCallParamIndices(cur, localCalls);
            if (!idxs) continue;
            const args = named(field(cur, "arguments"));
            for (const i of idxs) {
                if (args[i] && !args.slice(0, i + 1).some((a) => a.type === "spread_element")) reportObj(args[i]);
            }
        }
    }
}

/** Checks generic type-argument arity uses (`Client<T>` when `Client<T, Prefix>` now needs 2 type arguments). */
function checkGenericArityUses(userTree, user, node, { oldArity, newArity }, lines, found) {
    if (!oldArity || !newArity) return;
    const isRustUser = user.endsWith(".rs");
    for (const gen of within(userTree, /^generic_type$/)) {
        const nameNode = field(gen, "name") ?? field(gen, "type");
        if (!nameNode || nameNode.text.split(/\.|::/).at(-1) !== node.name || !lines.has(lineOf(nameNode))) continue;
        const argsNode = field(gen, "type_arguments");
        if (!argsNode) continue;
        const count = named(argsNode).filter((a) => !(isRustUser && a.type === "lifetime")).length;
        if (count < oldArity.min || count > oldArity.max) continue;
        if (count >= newArity.min && count <= newArity.max) continue;
        found.push({
            line: lineOf(gen),
            name: node.name,
            symbol: node.name,
            reason:
                count < newArity.min
                    ? `needs ${plural(newArity.min, "type argument")}, not ${count}`
                    : `takes at most ${plural(newArity.max, "type argument")}`,
        });
    }
}

/** Extracts string-literal property key names from a TS type node (`'a'` or `'a' | 'b'`). */
function tsStringLiteralKeyNames(typeNode) {
    if (!typeNode) return [];
    if (typeNode.type === "parenthesized_type") return tsStringLiteralKeyNames(typeNode.namedChildren[0]);
    if (typeNode.type === "union_type") return typeNode.namedChildren.flatMap(tsStringLiteralKeyNames);
    if (typeNode.type === "literal_type" && typeNode.namedChildren[0]?.type === "string")
        return [nameOf(typeNode.namedChildren[0])];
    return [];
}

/** Checks TS indexed-access lookup types (`Foo['email']`, `Foo['a' | 'email']`) and `Pick<Foo, 'email'>`. */
function checkTsLookupUses(userTree, node, { removedLookupProps, hasIndexSig }, lines, found) {
    if (!removedLookupProps?.length) return;
    for (const lkp of within(userTree, /^(?:lookup_type|generic_type)$/)) {
        let base, idx, checkIndexSig;
        if (lkp.type === "lookup_type") {
            [base, idx] = lkp.namedChildren;
            checkIndexSig = true;
        } else {
            if (field(lkp, "name")?.text !== "Pick" || hasIndexSig) continue;
            const args = named(field(lkp, "type_arguments"));
            if (args.length < 2) continue;
            [base, idx] = args;
            checkIndexSig = false;
        }
        if (!base || !idx) continue;
        if (base.text.replace(/<.*$/, "").split(".").at(-1) !== node.name || !lines.has(lineOf(base))) continue;
        const keys =
            lkp.type === "lookup_type" && idx.type !== "union_type" ? [nameOf(idx)] : tsStringLiteralKeyNames(idx);
        const hits = keys.filter((prop) => removedLookupProps.includes(prop));
        if (!hits.length) continue;
        if (checkIndexSig && hasIndexSig) {
            let at = lkp.parent;
            while (at && at.type !== "call_expression" && at.type !== "statement_block") at = at.parent;
            const isExpectType =
                at?.type === "call_expression" &&
                field(at, "function")?.text === "expectTypeOf" &&
                at.parent?.type === "member_expression" &&
                /^toEqualTypeOf$/.test(field(at.parent, "property")?.text ?? "") &&
                !/<\s*(?:unknown|any)\s*>/.test(at.parent.parent?.text ?? "");
            if (!isExpectType) continue;
        }
        for (const prop of hits)
            found.push({ line: lineOf(lkp), name: prop, symbol: `${node.name}.${prop}`, reason: GONE });
    }
}

/** Matches a Rust enum variant reference node (`Enum::Var` or bare `Var` on a linked line), returning variant name or null. */
function matchRustVariantRef(refNode, enumName, variants, lines) {
    if (!refNode || !lines.has(lineOf(refNode))) return null;
    if (refNode.type === "scoped_identifier" || refNode.type === "scoped_type_identifier") {
        const p = field(refNode, "path")?.text?.split("::").at(-1);
        const v = field(refNode, "name")?.text;
        return p === enumName && v && variants.has(v) ? v : null;
    }
    return refNode.type === "identifier" && variants.has(refNode.text) ? refNode.text : null;
}

/** Checks one Rust enum variant constructor call (`Enum::Var(a, b)`) against `ch`. */
function checkRustVariantCall(call, vName, ch, enumName, userTree, callCtx, found) {
    const args = named(field(call, "arguments"));
    const symbol = `${enumName}::${vName}`;
    if (ch.oldKind === "tuple" && ch.newKind !== "tuple") {
        found.push({ line: lineOf(call), name: vName, symbol, reason: "is no longer a tuple variant" });
        return;
    }
    if (ch.oldKind === "tuple" && ch.newKind === "tuple" && ch.oldArity !== ch.newArity) {
        if (args.length === ch.oldArity) {
            found.push({
                line: lineOf(call),
                name: vName,
                symbol,
                reason: `takes ${plural(ch.newArity, "argument")}, not ${args.length}`,
            });
        }
        return;
    }
    for (const { index, oldCls, newCls } of ch.slotChanges) {
        const arg = args[index];
        const argCls = arg ? typeOfArg(arg, call, "rs", userTree, callCtx) : null;
        if (argCls && isArgTypeBroken(argCls, oldCls, newCls, "rs", callCtx)) {
            found.push({
                line: lineOf(call),
                name: vName,
                symbol,
                reason: `takes ${newCls.raw} for field ${index + 1}, not ${oldCls.raw}`,
            });
            return;
        }
    }
}

/** Checks one Rust `tuple_struct_pattern` (`Enum::Var(a, ..)`) against `ch`. */
function checkRustVariantTuplePattern(pat, vName, ch, enumName, found) {
    if (ch.oldKind !== "tuple") return;
    const symbol = `${enumName}::${vName}`;
    if (ch.newKind !== "tuple") {
        found.push({ line: lineOf(pat), name: vName, symbol, reason: "is no longer a tuple variant" });
        return;
    }
    const elems = pat.namedChildren.slice(1);
    const hasRest = elems.some((e) => e.type === "remaining_field_pattern");
    const explicitCount = elems.filter((e) => e.type !== "remaining_field_pattern").length;
    const broken = hasRest
        ? explicitCount > ch.newArity
        : explicitCount === ch.oldArity && explicitCount !== ch.newArity;
    if (broken) {
        found.push({
            line: lineOf(pat),
            name: vName,
            symbol,
            reason: `has ${plural(ch.newArity, "field")}, not ${explicitCount}`,
        });
    }
}

/** Checks one Rust `struct_expression` or `struct_pattern` for a changed enum struct variant (`Enum::Var { a }`). */
function checkRustVariantStructSite(site, vName, ch, enumName, found) {
    if (ch.oldKind !== "struct") return;
    const symbol = `${enumName}::${vName}`;
    if (ch.newKind !== "struct") {
        found.push({ line: lineOf(site), name: vName, symbol, reason: "is no longer a struct variant" });
        return;
    }
    const isExpr = site.type === "struct_expression";
    const parts = isExpr ? named(field(site, "body")) : site.namedChildren.slice(1);
    const hasRest = parts.some((p) => p.type === (isExpr ? "base_field_initializer" : "remaining_field_pattern"));
    const fieldNodes = isExpr
        ? parts
              .filter((p) => p.type === "field_initializer" || p.type === "shorthand_field_initializer")
              .map((p) => field(p, "field") ?? p)
        : parts
              .filter((p) => p.type === "field_pattern")
              .map((p) => field(p, "name"))
              .filter(Boolean);
    const present = new Set(fieldNodes.map((n) => n.text));
    for (const fNode of fieldNodes) {
        if (ch.removedFields.includes(fNode.text)) {
            found.push({ line: lineOf(fNode), name: fNode.text, symbol: `${symbol}.${fNode.text}`, reason: GONE });
        }
    }
    if (!hasRest && ch.addedFields.length) {
        const missing = ch.addedFields.filter((f) => !present.has(f));
        if (missing.length) found.push({ line: lineOf(site), name: vName, symbol, reason: `needs ${quoted(missing)}` });
    }
}

/** Checks Rust enum variant payload arity/kind/type changes across constructor calls, struct variants, and patterns. */
function checkRustEnumVariantUses(userTree, node, variants, lines, callCtx, found) {
    if (!variants?.size) return;
    for (const call of within(userTree, /^call_expression$/)) {
        const vName = matchRustVariantRef(field(call, "function"), node.name, variants, lines);
        if (vName) checkRustVariantCall(call, vName, variants.get(vName), node.name, userTree, callCtx, found);
    }
    for (const pat of within(userTree, /^tuple_struct_pattern$/)) {
        const vName = matchRustVariantRef(field(pat, "type"), node.name, variants, lines);
        if (vName) checkRustVariantTuplePattern(pat, vName, variants.get(vName), node.name, found);
    }
    for (const site of within(userTree, /^(?:struct_expression|struct_pattern)$/)) {
        const ref = site.type === "struct_expression" ? field(site, "name") : field(site, "type");
        const vName = matchRustVariantRef(ref, node.name, variants, lines);
        if (vName) checkRustVariantStructSite(site, vName, variants.get(vName), node.name, found);
    }
    for (const id of within(userTree, /^scoped_identifier$/)) {
        const vName = matchRustVariantRef(id, node.name, variants, lines);
        const ch = vName ? variants.get(vName) : null;
        if (!ch || ch.oldKind !== "unit" || ch.newKind === "unit") continue;
        const p = id.parent;
        if (!p || /^(?:use_|scoped_use_|call_expression|tuple_struct_pattern|struct_pattern)/.test(p.type)) continue;
        found.push({
            line: lineOf(id),
            name: vName,
            symbol: `${node.name}::${vName}`,
            reason: ch.newKind === "tuple" ? `now takes ${plural(ch.newArity, "field")}` : "now requires struct fields",
        });
    }
}

/** Returns the mismatch reason for one `impl Trait for Struct` method vs changed trait method `ch`, or null. */
function rustTraitImplMismatchReason(sig, ch, userTree, callerCtx, typeCtx) {
    if (ch.arityChanged && sig.params.length === ch.prev.params.length && sig.params.length !== ch.now.params.length)
        return `needs ${plural(ch.now.params.length, "parameter")}, not ${sig.params.length}`;
    if (ch.asyncChanged && sig.isAsync === ch.prev.isAsync && sig.isAsync !== ch.now.isAsync)
        return ch.now.isAsync ? "must be async" : "is no longer async";
    if (ch.selfChanged && sig.selfKind === ch.prev.selfKind && sig.selfKind !== ch.now.selfKind)
        return `takes \`${ch.now.selfKind}\`, not \`${ch.prev.selfKind}\``;
    for (const { index, oldCls, newCls } of ch.paramChanges) {
        const implCls = classifyType(sig.params[index], "rs", userTree, new Set(), callerCtx);
        if (implCls && fitsCategory(implCls, oldCls, "rs", typeCtx) && !fitsCategory(implCls, newCls, "rs", typeCtx))
            return `takes ${newCls.raw} for parameter ${index + 1}, not ${oldCls.raw}`;
    }
    if (ch.retChange) {
        const implRet = sig.returnType
            ? classifyType(sig.returnType, "rs", userTree, new Set(), callerCtx)
            : { kind: "void", raw: "()" };
        if (
            implRet &&
            fitsCategory(implRet, ch.retChange.oldCls, "rs", typeCtx) &&
            !fitsCategory(implRet, ch.retChange.newCls, "rs", typeCtx)
        )
            return `must return ${ch.retChange.newCls.raw}, not ${ch.retChange.oldCls.raw}`;
    }
    return null;
}

/** Checks Rust `impl Trait for Struct` blocks against changed trait method signatures/return types. */
function checkRustTraitImplUses(userTree, node, traitMethods, lines, callerCtx, typeCtx, found) {
    if (!traitMethods?.size) return;
    for (const impl of within(userTree, /^impl_item$/)) {
        const tr = field(impl, "trait");
        if (!tr || tr.text.replace(/<.*$/, "").split("::").at(-1) !== node.name || !lines.has(lineOf(tr))) continue;
        const structName = field(impl, "type")?.text?.replace(/<.*$/, "").split("::").at(-1) ?? "";
        for (const fn of named(field(impl, "body"))) {
            if (fn.type !== "function_item") continue;
            const sig = readRustMethodSig(fn);
            const ch = sig && traitMethods.get(sig.name);
            const reason = ch ? rustTraitImplMismatchReason(sig, ch, userTree, callerCtx, typeCtx) : null;
            if (reason) {
                found.push({
                    line: lineOf(fn),
                    name: sig.name,
                    symbol: structName ? `${structName}.${sig.name}` : `${node.name}.${sig.name}`,
                    reason,
                });
            }
        }
    }
}

/** Checks Rust generic type instantiations (`Boxed<MyStruct>`) when `Boxed<T>` added trait bounds (`T: Clone`). */
function checkRustGenericTypeBounds(userTree, node, addedBounds, lines, after, typeCtx, found) {
    if (!addedBounds?.length) return;
    const blanket = typeCtx?.rustBlanketTraits?.() ?? new Set();
    const repo = after.linker.repository;
    for (const gen of within(userTree, /^generic_type$/)) {
        const nameNode = field(gen, "name") ?? field(gen, "type");
        if (!nameNode || nameNode.text.split("::").at(-1) !== node.name || !lines.has(lineOf(nameNode))) continue;
        const args = named(field(gen, "type_arguments")).filter((a) => a.type !== "lifetime");
        for (const { index, name: paramName, added } of addedBounds) {
            const arg = args[index];
            if (!arg) continue;
            const raw = arg.text.replace(/<.*$/, "").trim();
            const isRef = /^&/.test(raw);
            const concrete = raw
                .replace(/^&(?:'\w+\s+)?(?:mut\s+)?/, "")
                .split("::")
                .at(-1);
            if (!concrete) continue;
            const structs = repo.named(concrete).filter((n) => n.kind === "struct" || n.kind === "enum");
            if (structs.length !== 1) continue;
            for (const traitName of added) {
                if (isRef && (traitName === "Copy" || traitName === "Clone")) continue;
                if (!rustConcreteTypeHasTrait(structs[0], traitName, after, blanket)) {
                    found.push({
                        line: lineOf(gen),
                        name: node.name,
                        symbol: node.name,
                        reason: `requires \`${paramName}: ${traitName}\` (\`${concrete}\` does not implement \`${traitName}\`)`,
                    });
                    break;
                }
            }
        }
    }
}

/** Reports newly private Rust fields referenced in a `struct_expression` literal. */
function reportHiddenRustStructExpr(expr, structName, hiddenForUser, found) {
    let reported = false;
    for (const init of within(field(expr, "body"), /^(?:shorthand_)?field_initializer$/)) {
        const fn = (field(init, "field") ?? init).text;
        if (!hiddenForUser.has(fn)) continue;
        found.push({ line: lineOf(init), name: fn, symbol: `${structName}.${fn}`, reason: "is private now" });
        reported = true;
    }
    if (!reported) {
        const [firstHidden] = hiddenForUser;
        found.push({
            line: lineOf(expr),
            name: firstHidden,
            symbol: `${structName}.${firstHidden}`,
            reason: "is private now",
        });
    }
}

/** Checks Rust `struct_expression` and `struct_pattern` uses against newly private/restricted struct fields. */
function checkRustHiddenFieldLiterals(userTree, user, node, hiddenFields, lines, beforeRepo, afterRepo, found) {
    if (!hiddenFields?.size) return;
    const hiddenForUser = new Set(
        [...hiddenFields]
            .filter(([, visChange]) => isRustFieldNewlyHidden(user, node.path, visChange, beforeRepo, afterRepo))
            .map(([fName]) => fName),
    );
    if (!hiddenForUser.size) return;
    for (const one of within(userTree, /^(?:struct_expression|struct_pattern)$/)) {
        const tNode = one.type === "struct_expression" ? field(one, "name") : field(one, "type");
        if (!tNode || tNode.text.split("::").at(-1) !== node.name || !lines.has(lineOf(tNode))) continue;
        if (one.type === "struct_expression") {
            reportHiddenRustStructExpr(one, node.name, hiddenForUser, found);
        } else {
            for (const part of one.namedChildren) {
                const nm = part.type === "field_pattern" ? field(part, "name") : null;
                if (nm && hiddenForUser.has(nm.text))
                    found.push({
                        line: lineOf(nm),
                        name: nm.text,
                        symbol: `${node.name}.${nm.text}`,
                        reason: "is private now",
                    });
            }
        }
    }
}

/** Checks Go structural implementers when an interface method's signature or return type changed. */
function checkGoIfaceImplUses(before, user, userTree, node, goIfaceMethods, lines, callerCtx, found) {
    if (!goIfaceMethods?.changes?.size) return;
    const { subtypes } = before.linker;
    const samePkg = posix.dirname(user) === posix.dirname(node.path);
    const userFile = before.linker.repository.file(user);
    const importsTarget = [...(userFile?.imports?.values() ?? [])].some(
        (imp) =>
            before.linker.repository.target(userFile, imp.specifier)?.path &&
            posix.dirname(before.linker.repository.target(userFile, imp.specifier).path) === posix.dirname(node.path),
    );
    if (!samePkg && !importsTarget && !lines.size && goIfaceMethods.totalMethods < 2) return;
    const satisfying = new Set(subtypes.satisfying(before.linker.repository.node(node.id)).map(({ id }) => id));
    const implementers = before.files
        .get(user)
        .nodes.filter((one) => /^(?:struct|type)$/.test(one.kind) && satisfying.has(one.id));
    if (!implementers.length) return;
    const implNames = new Set(implementers.map((o) => o.name));
    for (const m of within(userTree, /^method_declaration$/)) {
        const recvType = field(m, "receiver")?.namedChildren?.[0];
        const recvName = field(recvType, "type")?.text?.replace(/^\*/, "").replace(/\[.*$/, "").trim();
        if (!recvName || !implNames.has(recvName)) continue;
        const mName = field(m, "name")?.text;
        const ch = mName && goIfaceMethods.changes.get(mName);
        if (!ch) continue;
        const sig = readGoMethodSig(m, userTree, callerCtx);
        if (sig && goMethodSigsMatch(sig, ch.prev) && !goMethodSigsMatch(sig, ch.now)) {
            found.push({
                line: sig.line,
                name: mName,
                symbol: `${recvName}.${mName}`,
                reason: `no longer implements ${node.name}.${mName}`,
            });
        }
    }
}

const GO_UNTYPED_LIT_RE =
    /^(?:int_literal|float_literal|rune_literal|interpreted_string_literal|raw_string_literal|true|false)$/;

/** True when a Go untyped literal may satisfy an unresolved external defined type (e.g. `5` -> `time.Duration`). */
export function isGoUntypedLitForExternalNominal(valNode, oldCls, newCls, after) {
    if (!valNode || !oldCls || newCls?.kind !== "nominal" || newCls.isPointer) return false;
    let cur = valNode;
    if (cur.type === "unary_expression") cur = cur.namedChildren[0];
    if (!cur || !GO_UNTYPED_LIT_RE.test(cur.type)) return false;
    if (!/^(?:number|string|boolean)$/.test(oldCls.kind)) return false;
    const known = after?.linker?.repository?.named(newCls.name) ?? [];
    return !known.some((n) => n.kind === "struct");
}

/** Checks Go `composite_literal` field initializers against changed struct field types. */
function checkGoStructLiteralTypes(userTree, user, node, goStructFields, lines, callCtx, found) {
    if (!goStructFields?.fieldMap?.size) return;
    const samePkg = posix.dirname(user) === posix.dirname(node.path);
    const { fieldMap, oldOrder } = goStructFields;
    for (const lit of within(userTree, /^composite_literal$/)) {
        const tNode = field(lit, "type");
        if (!tNode || tNode.text.split(".").at(-1) !== node.name || !lines.has(lineOf(tNode))) continue;
        const parts = named(field(lit, "body"));
        const isPositional = parts.length === oldOrder.length && parts.every((p) => p.type === "literal_element");
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            let fName = null,
                valNode = null;
            if (part.type === "keyed_element") {
                fName = field(part, "key")?.text?.trim();
                const rawVal = field(part, "value");
                valNode = rawVal?.type === "literal_element" ? rawVal.namedChildren[0] : rawVal;
            } else if (isPositional) {
                fName = oldOrder[i];
                valNode = part.namedChildren[0];
            }
            const ch = fName && fieldMap.get(fName);
            if (!ch || !valNode || (!samePkg && !ch.exported)) continue;
            if (isGoUntypedLitForExternalNominal(valNode, ch.oldCls, ch.newCls, callCtx?.after)) continue;
            const valCls = typeOfArg(valNode, lit, "go", userTree, callCtx);
            if (valCls && isArgTypeBroken(valCls, ch.oldCls, ch.newCls, "go", callCtx)) {
                found.push({
                    line: lineOf(part),
                    name: fName,
                    symbol: `${node.name}.${fName}`,
                    reason: `takes ${ch.newRaw}, not ${ch.oldRaw}`,
                });
            }
        }
    }
}

/** Checks TS typed object/value literals against narrowed property types and removed union/discriminated-union tags. */
function checkTsNarrowedAndUnionLiterals(userTree, node, { tsNarrowedProps, tsUnionRemoved }, lines, callCtx, found) {
    if (!tsNarrowedProps?.size && !tsUnionRemoved) return;
    const matchesTarget = (typeNode) => {
        let cur = typeNode;
        while (cur && /^(?:type_annotation|parenthesized_type|readonly_type)$/.test(cur.type))
            cur = cur.namedChildren[0];
        if (!cur) return false;
        const base =
            cur.type === "generic_type"
                ? (field(cur, "name")?.text ?? "").split(".").at(-1)
                : cur.type === "type_identifier" || cur.type === "nested_type_identifier"
                  ? cur.text.split(".").at(-1)
                  : "";
        return base === node.name && lines.has(lineOf(cur));
    };
    const checkValue = (rawExpr) => {
        const expr = unwrapParens(rawExpr);
        if (!expr) return;
        if (tsUnionRemoved?.kind === "literalUnion") {
            const key = tsLiteralKey(expr);
            if (key && tsUnionRemoved.removedLiterals.has(key)) {
                found.push({
                    line: lineOf(expr),
                    name: key,
                    symbol: node.name,
                    reason: `no longer accepts ${key}`,
                });
            }
            return;
        }
        if (expr.type !== "object") return;
        const kids = expr.namedChildren;
        for (let k = 0; k < kids.length; k++) {
            const item = kids[k];
            if (item.type !== "pair") continue;
            if (kids.slice(k + 1).some((c) => c.type === "spread_element")) continue;
            const prop = nameOf(field(item, "key"));
            const val = field(item, "value");
            if (!prop || !val) continue;
            const nInfo = tsNarrowedProps?.get(prop);
            if (nInfo) {
                const vCls = typeOfArg(val, expr, "ts", userTree, callCtx);
                if (vCls && isArgTypeBroken(vCls, nInfo.oldCls, nInfo.newCls, "ts", callCtx)) {
                    found.push({
                        line: lineOf(item),
                        name: prop,
                        symbol: `${node.name}.${prop}`,
                        reason: `takes ${nInfo.newRaw}, not ${nInfo.oldRaw}`,
                    });
                }
            }
            const tagSet = tsUnionRemoved?.removedTags?.get(prop);
            const litKey = tagSet ? tsLiteralKey(val) : null;
            if (litKey && tagSet.has(litKey)) {
                found.push({
                    line: lineOf(item),
                    name: prop,
                    symbol: `${node.name}.${prop}`,
                    reason: `no longer accepts ${litKey}`,
                });
            }
        }
    };
    for (const cur of within(
        userTree,
        /^(?:variable_declarator|satisfies_expression|return_statement|arrow_function)$/,
    )) {
        if (cur.type === "variable_declarator" && matchesTarget(field(cur, "type"))) checkValue(field(cur, "value"));
        else if (cur.type === "satisfies_expression" && matchesTarget(cur.namedChildren.at(-1)))
            checkValue(cur.namedChildren[0]);
        else if (cur.type === "arrow_function") {
            const body = field(cur, "body");
            if (body && body.type !== "statement_block" && matchesTarget(field(cur, "return_type"))) checkValue(body);
        } else if (cur.type === "return_statement") {
            let enc = cur.parent;
            while (
                enc &&
                !/^(?:function_declaration|arrow_function|function_expression|method_definition)$/.test(enc.type)
            )
                enc = enc.parent;
            if (enc && matchesTarget(field(enc, "return_type"))) checkValue(cur.namedChildren[0]);
        }
    }
}

/** Checks key map `keys` against Python `TypedDict` changes `td` and pushes any removed/missing-key breaks. */
function checkPyTypedDictKeys(keys, siteNode, td, typeName, found) {
    for (const rem of td.removed) {
        if (keys.has(rem))
            found.push({ line: lineOf(keys.get(rem)), name: rem, symbol: `${typeName}.${rem}`, reason: GONE });
    }
    if (td.addedRequired.length && [...td.oldRequired].every((k) => keys.has(k))) {
        const missing = td.addedRequired.filter((k) => !keys.has(k));
        if (missing.length)
            found.push({
                line: lineOf(siteNode),
                name: typeName,
                symbol: typeName,
                reason: `needs ${quoted(missing)}`,
            });
    }
}

/** Checks a Python `dictionary` literal node against `TypedDict` schema changes `td`. */
function checkPyTypedDictLiteral(dictNode, td, typeName, found) {
    if (dictNode?.type !== "dictionary" || dictNode.namedChildren.some((c) => c.type === "dictionary_splat")) return;
    const keys = new Map();
    for (const item of dictNode.namedChildren) {
        const kNode = item.type === "pair" ? field(item, "key") : null;
        if (kNode?.type === "string") keys.set(kNode.text.replace(/^[rRuUbBfF]*['"]+|['"]+$/g, ""), kNode);
    }
    checkPyTypedDictKeys(keys, dictNode, td, typeName, found);
}

/** Checks a Python `TypedDict(...)` keyword constructor call against `td`. */
function checkPyTypedDictCall(callNode, td, typeName, lines, found) {
    const fn = field(callNode, "function");
    if (!fn || fn.text.split(".").at(-1) !== typeName || !lines.has(lineOf(fn))) return;
    const args = named(field(callNode, "arguments"));
    if (args.some((a) => a.type === "dictionary_splat" || a.type === "list_splat")) return;
    const kwMap = new Map();
    for (const a of args) if (a.type === "keyword_argument") kwMap.set(field(a, "name")?.text, a);
    if (kwMap.size) checkPyTypedDictKeys(kwMap, callNode, td, typeName, found);
}

/** Checks Python `TypedDict` dict literals (`c: Config = {...}`, `return {...}`, `Config(k=v)`) for added/removed keys. */
function checkPyTypedDictUses(userTree, node, td, lines, found) {
    if (!td) return;
    const matchesTarget = (typeNode) =>
        typeNode?.text?.replace(/\[.*$/, "").trim().split(".").at(-1) === node.name && lines.has(lineOf(typeNode));
    for (const cur of within(userTree, /^(?:assignment|return_statement|call)$/)) {
        if (cur.type === "assignment" && matchesTarget(field(cur, "type"))) {
            checkPyTypedDictLiteral(field(cur, "right"), td, node.name, found);
        } else if (cur.type === "return_statement") {
            let enc = cur.parent;
            while (enc && enc.type !== "function_definition") enc = enc.parent;
            if (enc && matchesTarget(field(enc, "return_type")))
                checkPyTypedDictLiteral(cur.namedChildren[0], td, node.name, found);
        } else if (cur.type === "call") {
            checkPyTypedDictCall(cur, td, node.name, lines, found);
        }
    }
}

/** Collects 1-indexed lines in `file` where any use evaluates to `targetNode` (or an enum variant of `targetNode`). */
function linesReferencingTarget(file, evaluator, targetNode) {
    const lines = new Set();
    for (const uses of Object.values(file.uses)) {
        for (let i = 0; i < uses.length; i += 3) {
            const evVal = evaluator.evaluate(file, uses[i + 2]);
            if (evVal?.node === targetNode || evVal?.enumNode === targetNode) lines.add(uses[i]);
        }
    }
    return lines;
}

/** Checks classes/structs in `user` implementing interface `node` for newly added required members `added`. */
function checkInterfaceImplementers(before, after, file, user, node, added, targetNode, found) {
    if (node.kind !== "interface" || !added.length) return;
    const { evaluator, subtypes } = before.linker;
    const now = after.linker;
    const implementers = before.files
        .get(user)
        .nodes.filter((one) => /^(?:class|struct|type|enum)$/.test(one.kind) && !/\babstract\b/.test(one.signature));
    const satisfying = file.language.isStructural ? new Set(subtypes.satisfying(targetNode).map(({ id }) => id)) : null;
    for (const one of implementers) {
        const isImpl = satisfying
            ? satisfying.has(one.id)
            : evaluator.parents(one).some((parent) => parent?.node?.id === node.id);
        if (!isImpl) continue;
        const missing = added.filter(
            (name) => !hasMember(now.evaluator, { node: now.repository.node(one.id) }, name, node.id),
        );
        if (missing.length) {
            found.push({
                line: Number(/\d+/.exec(one.span)[0]),
                name: node.name,
                symbol: one.name,
                reason: `lacks ${quoted(missing)}`,
            });
        }
    }
}

/** Checks struct/object literals and exhaustive `match` expressions in `userTree` for added/removed members. */
function checkAddedRemovedLiterals(userTree, user, beforeRepo, type, lines, isWritten, found) {
    const { node, added } = type;
    const isEnum = node.kind === "enum";
    if (isEnum && type.isNonExhaustiveRustEnum && !isSameRustCrateUnit(user, node.path, beforeRepo)) return;
    if (!added.length && !(type.removed.length && node.kind === "struct")) return;
    for (const one of within(userTree, isEnum ? /^match_expression$/ : LITERALS)) {
        const written = isEnum ? null : typeIn(one);
        const isIt = isEnum
            ? named(field(one, "body")).some((arm) => lines.has(lineOf(arm)))
            : written?.text.split(/\.|::/).at(-1) === node.name && lines.has(lineOf(written));
        if (!isIt) continue;
        const extras =
            node.kind === "struct"
                ? one.type === "struct_pattern"
                    ? extraPatternFields(one, type.removed)
                    : extraFields(field(one, "body"), type.removed)
                : [];
        for (const extra of extras) {
            if (!isWritten(extra.text, node.name))
                found.push({
                    line: lineOf(extra),
                    name: extra.text,
                    symbol: `${node.name}.${extra.text}`,
                    reason: GONE,
                });
        }
        const missing = (isEnum ? lackingCases : lackingLiteral)(one, type);
        if (missing.length)
            found.push({ line: lineOf(one), name: node.name, symbol: node.name, reason: `needs ${quoted(missing)}` });
    }
}

/** Dispatches language-specific shape checks for one changed `type` in `userTree`. */
function checkLanguageShapeUses(env, type, lines) {
    const { before, after, user, userTree, isWritten, callerCtx, callCtx, found } = env;
    const { node } = type;
    checkGenericArityUses(userTree, user, node, type, lines, found);
    if (user.endsWith(".rs")) {
        checkRustEnumVariantUses(userTree, node, type.rustEnumVariants, lines, callCtx, found);
        checkRustTraitImplUses(userTree, node, type.rustTraitMethods, lines, callerCtx, callCtx, found);
        checkRustGenericTypeBounds(userTree, node, type.rustAddedBounds, lines, after, callCtx, found);
        checkRustHiddenFieldLiterals(
            userTree,
            user,
            node,
            type.rustHiddenFields,
            lines,
            before.linker.repository,
            after.linker.repository,
            found,
        );
    } else if (user.endsWith(".go") && type.goStructFields) {
        checkGoStructLiteralTypes(userTree, user, node, type.goStructFields, lines, callCtx, found);
    } else if (isTypeScript(user)) {
        checkTsLookupUses(userTree, node, type, lines, found);
        checkTsExcessLiteralUses(userTree, node, type, lines, isWritten, found);
        checkTsNarrowedAndUnionLiterals(userTree, node, type, lines, callCtx, found);
        if (type.reordered?.length)
            found.push(...findReorderedInterfaceLiteralUses(userTree, node.name, lines, type.reordered));
    } else if (/\.pyi?$/.test(user) && type.pyTypedDict) {
        checkPyTypedDictUses(userTree, node, type.pyTypedDict, lines, found);
    }
}

/**
 * The places in a file that lack what an edit added to a type, or have what it removed, as `{ line, name, symbol,
 * reason }`.
 */
export function unfitShapes(before, after, user, types, isWritten = () => false, extraCtx = null) {
    const file = before.linker.repository.file(user),
        found = [],
        callerCtx = { project: before, path: user, depth: 0 };
    let parsedTree;
    const getUserTree = () => (parsedTree === undefined ? (parsedTree = before.tree(user)) : parsedTree);
    for (const type of types) {
        const { node, added } = type;
        const targetNode = before.linker.repository.node(node.id);
        const lines = linesReferencingTarget(file, before.linker.evaluator, targetNode);
        checkInterfaceImplementers(before, after, file, user, node, added, targetNode, found);
        if (user.endsWith(".go") && type.goIfaceMethods)
            checkGoIfaceImplUses(before, user, getUserTree(), node, type.goIfaceMethods, lines, callerCtx, found);
        if (!lines.size) continue;
        const userTree = getUserTree();
        if (!userTree) continue;
        const callCtx = extraCtx ? { ...extraCtx, before, after, callerPath: user, callerRoot: userTree } : null;
        const env = { before, after, user, userTree, isWritten, callerCtx, callCtx, found };
        checkLanguageShapeUses(env, type, lines);
        checkAddedRemovedLiterals(userTree, user, before.linker.repository, type, lines, isWritten, found);
    }
    return found;
}
