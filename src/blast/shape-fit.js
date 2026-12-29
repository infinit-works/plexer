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

/** The interfaces and type aliases of a file by name. */
function typesIn(root) {
    if (!declared.has(root))
        declared.set(
            root,
            Map.groupBy(within(root, /^(?:interface|type_alias)_declaration$/), (one) => field(one, "name").text),
        );
    return declared.get(root);
}

/** The members that a value of a TypeScript type must have, from what its file says. */
export function requiredIn(type, root, seen = new Set()) {
    if (!type || seen.has(type)) return new Set();
    seen.add(type);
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

/** All property names (required or optional) directly declared on a TS interface/type, plus whether it has an index sig. */
function tsTypePropSummary(root, typeName) {
    const decls = typesIn(root).get(typeName) ?? [];
    if (!decls.length) return null;
    const props = new Set();
    let hasIndexSig = false;
    for (const decl of decls) {
        if (decl.type === "interface_declaration") {
            const ext = child(decl, "extends_type_clause");
            if (ext && /\bRecord\s*</.test(ext.text)) hasIndexSig = true;
            for (const m of named(field(decl, "body"))) {
                if (m.type === "index_signature") hasIndexSig = true;
                else if (/^(?:property|method)_signature$/.test(m.type)) props.add(nameOf(field(m, "name")));
            }
        } else if (decl.type === "type_alias_declaration") {
            const val = field(decl, "value");
            if (val?.type === "object_type") {
                for (const m of named(val)) {
                    if (m.type === "index_signature") hasIndexSig = true;
                    else if (/^(?:property|method)_signature$/.test(m.type)) props.add(nameOf(field(m, "name")));
                }
            }
        }
    }
    return { props, hasIndexSig };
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
            if (arityChanged)
                found.push({ node, required: null, added: [], removed: [], members: [], count: 0, oldArity, newArity });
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
            hasIndexSig = false;
        if (isTs && (node.kind === "interface" || node.kind === "type")) {
            const oldSum = tsTypePropSummary(before.tree(path), node.name);
            const newSum = tsTypePropSummary(after.tree(path), node.name);
            if (oldSum && newSum) {
                removedLookupProps = [...oldSum.props].filter((p) => !newSum.props.has(p));
                hasIndexSig = newSum.hasIndexSig;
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

/** What a literal of the type at this place in the code lacks. */
function lackingLiteral(node, { node: type, required, added, members, count }) {
    if (node.type === "struct_expression") {
        const parts = named(field(node, "body"));
        const has = new Set(parts.map((part) => (field(part, "field") ?? part).text));
        return parts.some((part) => part.type === "base_field_initializer") || !members.every((name) => has.has(name))
            ? []
            : added.filter((name) => !has.has(name));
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

const LITERALS = /^(?:struct_expression|composite_literal|variable_declarator|satisfies_expression)$/;
const typeIn = (node) =>
    node.type === "struct_expression" ? field(node, "name") : (writtenType(node) ?? node.namedChildren.at(-1));

/** The fields that a literal still has and its type has not. */
function extraFields(node, removed) {
    const names = [...within(node, /^(?:shorthand_)?field_initializer$|^keyed_element$/)].map(
        (one) => field(one, "field") ?? field(one, "key") ?? one,
    );
    return names.filter((one) => removed.includes(one.text));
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
export function unfitShapes(before, after, user, types) {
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
            for (const extra of node.kind === "struct" ? extraFields(field(one, "body"), type.removed) : []) {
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
