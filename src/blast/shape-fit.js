/**
 * What an edit added to a type that code elsewhere has to add as well: a field in a literal, a member in a class that
 * implements it, or a case in a `match` that names them all.
 */
import { child, field, named } from "../graph/types/nodes.js";
import { plural } from "../util/spans.js";
import { classifyType, fitsCategory } from "./type-fit.js";
import { findReorderedInterfaceLiteralUses, genericTypeArity, reorderedInterfaceMethods } from "./ts-fit.js";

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

/** The members that a value of a TypeScript type must have, from what its file says. */
export function requiredIn(type, root, seen = new Set()) {
    const key = type?.id ?? type;
    if (!type || seen.has(key)) return new Set();
    seen.add(key);
    const all = (parts) => new Set(parts.flatMap((part) => [...requiredIn(part, root, seen)]));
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
            return requiredIn(field(type, "value"), root, seen);
        case "intersection_type":
        case "parenthesized_type":
            return all(named(type));
        case "type_identifier":
            return all(typesIn(root).get(type.text) ?? []);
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

/** Collects public instance props for TS class `className` in `root`, or null. */
function tsClassPropSummary(root, className) {
    const decls = classesIn(root).get(className) ?? [];
    if (decls.length !== 1) return null;
    return tsClassDeclProps(decls[0]);
}

const tsPropsCache = new WeakMap();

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
function tsMergePropParts(parts, root, seen, baseProps = null, baseIndexSig = false, baseUnknown = false) {
    const props = new Set(baseProps ?? []);
    let hasIndexSig = baseIndexSig;
    let hasUnknownBase = baseUnknown;
    for (const part of parts) {
        const sub = tsPropsOfType(part, root, seen);
        if (!sub) hasUnknownBase = true;
        else {
            if (sub.hasIndexSig) hasIndexSig = true;
            if (sub.hasUnknownBase) hasUnknownBase = true;
            for (const p of sub.props) props.add(p);
        }
    }
    return { props, hasIndexSig, hasUnknownBase };
}

/** Resolves a named TS interface, type alias, or class in `root` with per-tree memoization. */
function tsNamedTypeProps(name, root, seen) {
    let cache = tsPropsCache.get(root);
    if (!cache) {
        cache = new Map();
        tsPropsCache.set(root, cache);
    }
    if (cache.has(name)) return cache.get(name);
    const key = `name:${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const decls = [...(typesIn(root).get(name) ?? []), ...(classesIn(root).get(name) ?? [])];
    if (!decls.length) {
        cache.set(name, null);
        return null;
    }
    const props = new Set();
    let hasIndexSig = false;
    let hasUnknownBase = false;
    for (const decl of decls) {
        const sub = tsPropsOfType(decl, root, seen);
        if (!sub) {
            cache.set(name, null);
            return null;
        }
        if (sub.hasIndexSig) hasIndexSig = true;
        if (sub.hasUnknownBase) hasUnknownBase = true;
        for (const p of sub.props) props.add(p);
    }
    const result = { props, hasIndexSig, hasUnknownBase };
    cache.set(name, result);
    return result;
}

/**
 * Resolves all declared property names (required or optional) of a TS type AST node in `root`,
 * plus whether it has an index signature (`hasIndexSig`) or unresolvable base (`hasUnknownBase`). Returns null when unknown.
 */
export function tsPropsOfType(typeNode, root, seen = new Set()) {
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
                return tsPropsOfType(field(node, "type_arguments")?.namedChildren?.[0], root, seen);
            return gName === "Record" ? { props: new Set(), hasIndexSig: true, hasUnknownBase: false } : null;
        }
        case "union_type": {
            const nonNull = named(node).filter((m) => !/^(?:undefined|null|void)$/.test(m.text.trim()));
            return nonNull.length === 1 ? tsPropsOfType(nonNull[0], root, seen) : null;
        }
        case "object_type":
        case "interface_body":
            return { ...tsObjectBodyProps(node), hasUnknownBase: false };
        case "interface_declaration": {
            const body = tsPropsOfType(field(node, "body"), root, seen) ?? {
                props: new Set(),
                hasIndexSig: false,
                hasUnknownBase: false,
            };
            const ext = child(node, "extends_type_clause");
            return ext
                ? tsMergePropParts(named(ext), root, seen, body.props, body.hasIndexSig, body.hasUnknownBase)
                : body;
        }
        case "type_alias_declaration":
            return tsPropsOfType(field(node, "value"), root, seen);
        case "intersection_type":
            return tsMergePropParts(named(node), root, seen);
        case "class_declaration": {
            const cls = tsClassDeclProps(node);
            return cls.hasSuper ? null : { props: cls.props, hasIndexSig: cls.hasIndexSig, hasUnknownBase: false };
        }
        case "type_identifier":
            return tsNamedTypeProps(node.text, root, seen);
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
function tsTypePropSummary(root, typeName) {
    if (!(typesIn(root).get(typeName)?.length > 0)) return null;
    return tsNamedTypeProps(typeName, root, new Set());
}

/** Returns the set of TS interface/type names in `root` that declare an index signature or extend `Record<...>`. */
export function tsIndexSigTypeNames(root) {
    const out = new Set();
    if (!root) return out;
    for (const [name] of typesIn(root)) {
        if (tsTypePropSummary(root, name)?.hasIndexSig) out.add(name);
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
/** The types of a file whose members changed for code elsewhere, as `{ node, added, removed, … }`. */
export function changedTypes(before, after, path, texts, names) {
    const found = [],
        isTs = isTypeScript(path),
        isRust = path.endsWith(".rs"),
        isChanged = (suffix) => [...names].some((name) => name === suffix || name.startsWith(`${suffix}.`));
    for (const node of before.files.get(path).nodes) {
        const now = after.linker.repository.node(node.id);
        const isGenericKind = /^(?:interface|struct|enum|type|class)$/.test(node.kind);
        if (!isGenericKind || now?.kind !== node.kind || !isChanged(node.id.slice(path.length + 1))) continue;
        const oldArity = isTs || isRust ? genericTypeArity(before.tree(path), node.name, isRust) : null;
        const newArity = isTs || isRust ? genericTypeArity(after.tree(path), node.name, isRust) : null;
        const arityChanged = Boolean(
            oldArity && newArity && (newArity.min > oldArity.min || newArity.max < oldArity.max),
        );
        if (node.kind === "class") {
            let removedLookupProps = [];
            if (isTs) {
                const oldSum = tsClassPropSummary(before.tree(path), node.name);
                const newSum = tsClassPropSummary(after.tree(path), node.name);
                if (oldSum && newSum && !newSum.hasSuper && !newSum.hasIndexSig) {
                    removedLookupProps = [...oldSum.props].filter(
                        (p) => !newSum.props.has(p) && !hasProjectMember(after.linker.evaluator, { node: now }, p),
                    );
                }
            }
            if (arityChanged || removedLookupProps.length)
                found.push({
                    node,
                    required: null,
                    added: [],
                    removed: [],
                    members: [],
                    count: 0,
                    oldArity: arityChanged ? oldArity : null,
                    newArity: arityChanged ? newArity : null,
                    reordered: [],
                    removedLookupProps,
                    hasIndexSig: false,
                    hasUnknownBase: false,
                });
            continue;
        }
        const members = [before, after].map((project) =>
            membersOf(project, path, project.linker.repository.node(node.id)),
        );
        const isNeeded = (name, member) =>
            node.kind === "interface" ? member && !hasBody(member, texts[1]) : node.kind !== "type";
        const requiredBy = (project) => requiredIn({ type: "type_identifier", text: node.name }, project.tree(path));
        const required = isTs && node.kind !== "enum" ? [before, after].map(requiredBy) : null;
        const [had, has] = required ?? members,
            isNew = (name) => !had.has(name) && (required || isNeeded(name, members[1].get(name)));
        const added = [...has.keys()].filter(isNew);
        const removed = [...members[0].keys()].filter((name) => !members[1].has(name));
        const reordered =
            isTs && node.kind === "interface"
                ? reorderedInterfaceMethods(before.tree(path), after.tree(path), node.name, classifyType, fitsCategory)
                : [];
        let removedLookupProps = [],
            hasIndexSig = false,
            hasUnknownBase = false;
        if (isTs && (node.kind === "interface" || node.kind === "type")) {
            const oldSum = tsTypePropSummary(before.tree(path), node.name);
            const newSum = tsTypePropSummary(after.tree(path), node.name);
            if (oldSum && newSum) {
                removedLookupProps = [...oldSum.props].filter(
                    (p) => !newSum.props.has(p) && !hasProjectMember(after.linker.evaluator, { node: now }, p),
                );
                hasIndexSig = newSum.hasIndexSig;
                hasUnknownBase = newSum.hasUnknownBase;
            }
        }
        if (
            added.length ||
            (removed.length && node.kind === "struct") ||
            arityChanged ||
            reordered.length ||
            removedLookupProps.length
        )
            found.push({
                node,
                required,
                added,
                removed,
                members: [...members[0].keys()],
                count: members[1].size,
                oldArity: arityChanged ? oldArity : null,
                newArity: arityChanged ? newArity : null,
                reordered,
                removedLookupProps,
                hasIndexSig,
                hasUnknownBase,
            });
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

    const isAsyncFn = (fnNode) =>
        /\basync\b/.test(
            fnNode.text.slice(0, (field(fnNode, "body")?.startIndex ?? fnNode.endIndex) - fnNode.startIndex),
        );

    const localCalls = collectLocalTsTypedParams(userTree, matchesTarget);

    for (const cur of within(
        userTree,
        /^(?:variable_declarator|satisfies_expression|return_statement|arrow_function|call_expression)$/,
    )) {
        if (cur.type === "variable_declarator") {
            if (matchesTarget(field(cur, "type"))) reportObj(field(cur, "value"));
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

/** Checks TS indexed-access lookup types (`Foo['email']`) when `email` was removed from `Foo`. */
function checkTsLookupUses(userTree, node, { removedLookupProps, hasIndexSig }, lines, found) {
    if (!removedLookupProps?.length) return;
    for (const lkp of within(userTree, /^lookup_type$/)) {
        const [base, idx] = lkp.namedChildren;
        if (!base || !idx) continue;
        if (base.text.replace(/<.*$/, "").split(".").at(-1) !== node.name || !lines.has(lineOf(base))) continue;
        const prop = nameOf(idx);
        if (!removedLookupProps.includes(prop)) continue;
        if (hasIndexSig) {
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
        found.push({ line: lineOf(lkp), name: prop, symbol: `${node.name}.${prop}`, reason: GONE });
    }
}

/**
 * The places in a file that lack what an edit added to a type, or have what it removed, as `{ line, name, symbol,
 * reason }`.
 */
export function unfitShapes(before, after, user, types, isWritten = () => false) {
    const file = before.linker.repository.file(user),
        found = [];
    for (const type of types) {
        const { node, added } = type,
            lines = new Set(),
            { evaluator, subtypes } = before.linker,
            now = after.linker;
        for (const uses of Object.values(file.uses)) {
            for (let i = 0; i < uses.length; i += 3)
                if (evaluator.evaluate(file, uses[i + 2])?.node === before.linker.repository.node(node.id))
                    lines.add(uses[i]);
        }
        if (node.kind === "interface" && added.length) {
            const implementers = before.files
                .get(user)
                .nodes.filter(
                    (one) => /^(?:class|struct|type|enum)$/.test(one.kind) && !/\babstract\b/.test(one.signature),
                );
            const satisfying = file.language.isStructural
                ? new Set(subtypes.satisfying(before.linker.repository.node(node.id)).map(({ id }) => id))
                : null;
            for (const one of implementers) {
                if (
                    !(satisfying
                        ? satisfying.has(one.id)
                        : evaluator.parents(one).some((parent) => parent?.node?.id === node.id))
                )
                    continue;
                const missing = added.filter(
                    (name) => !hasMember(now.evaluator, { node: now.repository.node(one.id) }, name, node.id),
                );
                if (missing.length)
                    found.push({
                        line: Number(/\d+/.exec(one.span)[0]),
                        name: node.name,
                        symbol: one.name,
                        reason: `lacks ${quoted(missing)}`,
                    });
            }
        }
        if (!lines.size) continue;
        const userTree = before.tree(user);
        checkGenericArityUses(userTree, user, node, type, lines, found);
        if (isTypeScript(user)) {
            checkTsLookupUses(userTree, node, type, lines, found);
            checkTsExcessLiteralUses(userTree, node, type, lines, isWritten, found);
            if (type.reordered?.length)
                found.push(...findReorderedInterfaceLiteralUses(userTree, node.name, lines, type.reordered));
        }
        if (!added.length && !(type.removed.length && node.kind === "struct")) continue;
        for (const one of within(userTree, node.kind === "enum" ? /^match_expression$/ : LITERALS)) {
            const isEnum = node.kind === "enum",
                written = isEnum ? null : typeIn(one);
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
                if (isWritten(extra.text, node.name)) continue;
                found.push({
                    line: lineOf(extra),
                    name: extra.text,
                    symbol: `${node.name}.${extra.text}`,
                    reason: GONE,
                });
            }
            const missing = (isEnum ? lackingCases : lackingLiteral)(one, type);
            if (missing.length)
                found.push({
                    line: lineOf(one),
                    name: node.name,
                    symbol: node.name,
                    reason: `needs ${quoted(missing)}`,
                });
        }
    }
    return found;
}
