/** How TypeScript and JavaScript name, type and call things. */
import { USE } from "./collect.js";
import { OUTSIDE } from "./evaluate.js";
import { exitOf, field, inner, named, positionOf, returnedIn } from "./nodes.js";
import { COMMON_MEMBERS, each, mapped } from "./outside.js";
import { WHOLE } from "./terms.js";

const FUNCTIONS = [
    "function_declaration",
    "generator_function_declaration",
    "method_definition",
    "arrow_function",
    "function_expression",
    "generator_function",
    "function_signature",
    "method_signature",
    "abstract_method_signature",
    "call_signature",
    "construct_signature",
    "function_type",
    "constructor_type",
];
const CLASSES = [
    "class_declaration",
    "abstract_class_declaration",
    "class",
    "interface_declaration",
    "enum_declaration",
    "type_alias_declaration",
];
const BLOCKS = [
    "statement_block",
    "for_in_statement",
    "for_statement",
    "catch_clause",
    "switch_body",
    "mapped_type_clause",
    "conditional_type",
];
const TYPES = new Set([
    "type_annotation",
    "type_arguments",
    "type_parameters",
    "interface_declaration",
    "type_alias_declaration",
    "implements_clause",
    "adding_type_annotation",
    "omitting_type_annotation",
    "opting_type_annotation",
    "asserts_annotation",
    "type_predicate_annotation",
]);
const VALUES = new Set(["arrow_function", "class", "function_expression", "generator_function"]);
/** The member of the result of a function with the type `x is User` that holds `User`. */
const PREDICATE = "x is";
/** Types of the language that have the members of their first argument. */
const WRAPPERS = /^(?:NonNullable|Omit|Partial|Pick|Readonly|Required)$/;
const FUNCTION_WRAPPERS = /(?:^|\.)(?:memo|forwardRef)$/;
/**
 * The functions of React whose type argument is what their first argument is or returns, or for `useContext` what it
 * holds.
 */
const HOOKS = /^(?:React\.)?(?:createContext|useContext|useMemo|useRef|useState)$/;
const kindsOf = (kind, types) => types.map((type) => [type, kind]);
const literal = (_node, t) => t.literal();
const unquoted = (text) => text.replace(/^(['"`])(.*)\1$/s, "$2");

const WRAPPED_EXPR = new Set(["parenthesized_expression", "as_expression", "satisfies_expression", "type_assertion"]);

/**
 * The definition whose value a function or class is: `const run = () => 1`, `run = memo(() => 1)`, `exports.User =
 * class {}`.
 */
function definitionOf(node) {
    if (node.type === "function_signature" || (node.type === "method_signature" && node.parent.type === "class_body"))
        return implementationOf(node);
    if (!VALUES.has(node.type)) return node;
    let value = node;
    while (
        (value.parent?.type === "arguments" && FUNCTION_WRAPPERS.test(field(value.parent.parent, "function")?.text)) ||
        WRAPPED_EXPR.has(value.parent?.type)
    )
        value = value.parent?.type === "arguments" ? value.parent.parent : value.parent;
    const { parent } = value,
        isValue = value.fieldName === "value" || value.fieldName === "right";
    return isValue && parent.type !== "pair" ? parent : node;
}

/** The function that follows its overloads, which have no definition of their own. */
function implementationOf(signature) {
    const isExported = signature.parent.type === "export_statement",
        name = field(signature, "name").text;
    for (let next = (isExported ? signature.parent : signature).nextNamedSibling; next; next = next.nextNamedSibling) {
        const of = field(next, "declaration") ?? next;
        if (field(of, "name")?.text !== name) break;
        if (of.type !== signature.type) return of;
    }
    return signature;
}

/** The specifier in `import("./a")` and `require("./a")`. */
function loadedModule(node) {
    if (node?.type === "await_expression") return loadedModule(node.namedChildren[0]);
    const [path] =
        node?.type === "call_expression" && /^(?:import|require)$/.test(field(node, "function").text)
            ? named(field(node, "arguments"))
            : [];
    return path?.type === "string" ? unquoted(path.text) : null;
}

const EXPORTS = /^(?:module|(?:module\.)?exports)$/;

/** What `this` is in a function: the object that it becomes a member of, or what `new` makes of the function itself. */
function declareThis(node, declare) {
    const object = node.fieldName === "right" ? field(field(node.parent, "left"), "object") : null,
        suffix = declare.suffixOf(definitionOf(node));
    if (object && !EXPORTS.test(object.text))
        declare.receiver((t) => t.of(object), { maker: declare.known(prototypeOf(object)) });
    else if (node.parent.type === "pair") declare.receiver((t) => t.of(node.parent.parent));
    else if (suffix !== undefined && !declare.scope.enclosingClass)
        declare.receiver((t) => t.add(["self", suffix]), { maker: { suffix } });
}

/** `app` in `const app = (module.exports = …)`, and what comes after the first "=" there. */
const nameOf = ({ parent }) =>
    /^(?:parenthesized|assignment)_expression$/.test(parent.type)
        ? nameOf(parent)
        : parent.type === "variable_declarator"
          ? field(parent, "name")
          : null;
const withoutParentheses = (node) =>
    node?.type === "parenthesized_expression" ? withoutParentheses(node.namedChildren[0]) : node;

/** `User` in `User.prototype`. */
const prototypeOf = (node) =>
    node.type === "member_expression" && field(node, "property").text === "prototype" ? field(node, "object") : null;

/**
 * What a condition says about variables when it holds, or when it does not: `!(x instanceof User)`, or `isUser(x)` with
 * the result `x is User`.
 */
function* tested(condition, holds) {
    const operator = field(condition, "operator")?.text,
        [left, right] = ["left", "right"].map((side) => field(condition, side));
    if (condition?.type === "parenthesized_expression") yield* tested(condition.namedChildren[0], holds);
    else if (operator === "!") yield* tested(field(condition, "argument"), !holds);
    else if (/^(?:&&|\|\|)$/.test(operator)) {
        const [some, more] = [left, right].map((side) => [...tested(side, holds)]);
        if (operator === (holds ? "&&" : "||")) yield* [...some, ...more];
        else
            for (const [name, one] of some) {
                for (const [same, other] of more)
                    if (same.text === name.text) yield [name, (t) => t.any([one(t), other(t)])];
            }
    }
    const args = named(field(condition, "arguments")),
        called = field(condition, "function"),
        isClass = operator === "instanceof";
    const name = isClass ? left : called && args[0],
        type = (t) => (isClass ? t.of(right) : t.get(t.call(t.of(called), args.length), PREDICATE));
    if (name?.type === "identifier")
        yield [name, (t) => (holds ? t.narrowed(type(t), t.of(name)) : t.except(t.of(name), type(t)))];
}

function narrow(condition, holds, place, declare) {
    if (place) for (const [name, value] of tested(condition, holds)) declare.narrow(name.text, value, place);
}

/** An `if`, also without an `else` when the code after it is only reached without its body, or `x ? y : z`. */
function declareTest(node, declare) {
    const test = field(node, "condition"),
        body = field(node, "consequence"),
        rest = { startIndex: node.endIndex, endIndex: node.parent.endIndex };
    narrow(test, true, body, declare);
    narrow(test, false, field(node, "alternative") ?? (exitOf(body) ? rest : null), declare);
}

/** Whether `import("./a")` is a value and no type, as in `import("./a").User`. */
const isPromise = ({ parent }) =>
    parent.type !== "type_query" &&
    (parent.type !== "member_expression" || /^(?:then|catch|finally)$/.test(field(parent, "property").text));

/** Binds each name in a pattern to its part of the value. */
function bind(target, value, declare, options) {
    switch (target?.type) {
        case "identifier":
        case "shorthand_property_identifier_pattern":
            declare.variable(target, value, options);
            break;
        case "assignment_pattern":
        case "object_assignment_pattern":
            bind(field(target, "left"), (t) => t.first([value(t), t.of(field(target, "right"))]), declare, options);
            break;
        case "pair_pattern":
            bind(field(target, "value"), value, declare, options);
            break;
        case "rest_pattern":
            bind(target.namedChildren[0], () => null, declare);
            break;
        case "array_pattern":
            for (const part of named(target)) bind(part, (t) => t.at(value(t), positionOf(part)), declare, options);
            break;
        case "object_pattern":
            for (const part of named(target)) {
                const key =
                    field(part, "key") ?? (part.type === "object_assignment_pattern" ? field(part, "left") : part);
                const of = part.type === "rest_pattern" ? value : (t) => t.get(value(t), unquoted(key.text));
                if (of !== value && !options?.isAlias) declare.use(key, of);
                bind(part, of, declare, options);
            }
    }
}

/** What gets the arguments of a call or of `new`, preserving explicit and inferred type arguments. */
function taker(call, t, skipArg = null) {
    if (call.type === "new_expression") return t.get(madeBy(call, t), "constructor");
    const args = named(field(call, "arguments"));
    const types = named(field(call, "type_arguments")).map((type) => t.of(type));
    const fn = t.with(t.of(field(call, "function")), types);
    return args.length
        ? t.given(
              fn,
              args.map((arg) => (arg === skipArg ? null : t.of(arg))),
          )
        : fn;
}

/**
 * The type that the code around an expression asks for, such as the declared type of the variable it is assigned to.
 */
function expected(node, t) {
    const { parent } = node;
    switch (parent?.type) {
        case "parenthesized_expression":
        case "ternary_expression":
        case "await_expression":
        case "jsx_expression":
            return expected(parent, t);
        case "jsx_attribute":
            return attribute(parent, t);
        case "arguments":
            return t.parameter(taker(parent.parent, t, node), parent.namedChildren.indexOf(node));
        case "object":
            return t.get(expected(parent, t), unquoted(field(node, "name").text));
        case "variable_declarator":
        case "public_field_definition":
        case "required_parameter":
        case "optional_parameter":
            return t.type(field(parent, "type"));
        case "as_expression":
            return parent.namedChildren[1]?.text === "const" ? expected(parent, t) : t.type(parent.namedChildren[1]);
        case "satisfies_expression":
            return parent.namedChildren[0] === node && parent.namedChildren[1] ? t.type(parent.namedChildren[1]) : null;
        case "assignment_expression": {
            const left = field(parent, "left"),
                known = left.type === "identifier" && t.lookup(left.text, node.scope, left.startIndex);
            return known && !known.isTyped ? null : t.of(left); // One value says nothing about the next.
        }
        case "pair":
            return t.get(expected(parent.parent, t), unquoted(field(parent, "key").text));
        case "array":
            return t.item(expected(parent, t));
        case "return_statement": {
            const scope = node.scope.closest((s) => s.kind === "function");
            return scope ? expectedReturn(scope.node, scope, t) : null;
        }
        case "arrow_function":
            return expectedReturn(parent, parent.opens, t);
        default:
            return null;
    }
}

/** The expected return type of a function from its own annotation, an outer IIFE context, or a curried outer signature. */
function expectedReturn(fnNode, scope, t) {
    if (field(fnNode, "return_type")) return t.result(scope);
    let fn = fnNode;
    while (fn.parent?.type === "parenthesized_expression") fn = fn.parent;
    if (fn.parent?.type === "call_expression" && field(fn.parent, "function") === fn) return expected(fn.parent, t);
    const outer = expected(fnNode, t);
    return outer != null ? t.call(outer) : t.result(scope);
}

function declareParameter(node, declare) {
    const pattern = field(node, "pattern") ?? field(node, "name"),
        type = field(node, "type"),
        value = field(node, "value"),
        { scope } = declare;
    if (!pattern) return;
    if (pattern.type === "this") {
        declare.receiver((t) => t.type(type));
        return;
    }
    const isRest = pattern.type === "rest_pattern",
        at = named(node.parent)
            .filter((p) => field(p, "pattern")?.type !== "this")
            .indexOf(node);
    const of = (t) =>
        type
            ? t.type(type)
            : (t.of(value) ?? documented(scope.node, "param", t, pattern.text) ?? parameterOf(scope.node, at, t));
    const target = isRest ? pattern.namedChildren[0] : pattern;
    if (target.type === "identifier") declare.parameter(target, of, { isTyped: Boolean(type), isRest });
    else {
        bind(target, of, declare, { isTyped: Boolean(type) });
        scope.params.push(of);
        if (target.type === "object_pattern") {
            for (const part of named(target)) {
                if (part.type === "rest_pattern") continue;
                const key =
                    field(part, "key") ?? (part.type === "object_assignment_pattern" ? field(part, "left") : part);
                if (key) (scope.paramNames ??= []).push(unquoted(key.text));
            }
        }
    }
    if (
        node.namedChildren.some((c) => c.type === "accessibility_modifier" || c.type === "override_modifier") ||
        /^readonly\b/.test(node.text)
    )
        declare.field(pattern.text, of, { isTyped: Boolean(type) });
}

const DOCUMENTED = /^(?:assignment|export|expression|lexical|pair|variable)/;
const TAG = /@(param|return|type)s?\s+\{[?!]?([^{}]+)\}(?:\s+\[?([\w$]+))?/g;

/**
 * The type in the comment before a definition, as in `@param {User} user`. It reads names that the file knows,
 * `import("./user")` and `|`.
 */
function documented(node, tag, t, name) {
    let at = node;
    while (at && at.previousSibling?.type !== "comment") at = DOCUMENTED.test(at.parent?.type) ? at.parent : null;
    const [, , types] =
        [...(at?.previousSibling.text ?? "").matchAll(TAG)].find(
            (one) => one[1] === tag && (!name || one[3] === name),
        ) ?? [];
    const read = (type) => {
        const [, path, first, rest] =
            /^(?:import\(["']([^"']+)["']\))?([\w$]*)((?:\.[\w$]+)*)$/.exec(type.trim()) ?? [];
        const isKnown = first && (t.imports.has(first) || t.lookup(first, node.scope, node.startIndex));
        const start = path ? t.module(path, WHOLE) : isKnown ? t.named(first, node.scope, node.startIndex, true) : null;
        return start === null
            ? null
            : rest
                  .split(".")
                  .slice(1)
                  .reduce((of, member) => t.get(of, member, true), start);
    };
    return types ? t.instance(t.any(types.split("|").map(read))) : null;
}

const given = (node, type, value) => (t) => {
    if (type) return t.type(type);
    const doc = documented(node, "type", t);
    if (doc) return doc;
    const unw = withoutParentheses(value);
    if (isAsTypeMember(unw)) {
        const obj = field(unw, "object");
        return obj.type === "satisfies_expression"
            ? t.otherwise(t.of(obj.namedChildren[0]), t.instance(t.of(unw)))
            : t.instance(t.of(unw));
    }
    return t.of(value);
};

/** What a function without parameter types gets for one of them, from the place where it is written. */
function parameterOf(node, at, t) {
    const { parent } = node;
    if (parent?.type !== "arguments") return t.parameter(expected(node, t), at);
    return t.parameter(taker(parent.parent, t, node), parent.namedChildren.indexOf(node), at);
}

function returned(node) {
    const body = field(node, "body");
    if (!body || /^generator/.test(node.type)) return [];
    return body.type === "statement_block" ? returnedIn(body) : [body];
}

/** The members that `{ … }` lists, for a value as well as for a type. */
function members(node, t) {
    const known = new Map();
    for (const part of named(node)) {
        const name =
            field(part, "name") ?? field(part, "key") ?? (part.type === "shorthand_property_identifier" ? part : null);
        if (part.type === "call_signature" || (part.type === "construct_signature" && named(node).length === 1))
            return t.signature(part.opens);
        if (name && !known.has(unquoted(name.text)))
            known.set(
                unquoted(name.text),
                field(part, "type")
                    ? t.type(field(part, "type"))
                    : /^method_|_method/.test(part.type)
                      ? t.definition(part)
                      : t.of(field(part, "value") ?? part),
            );
    }
    return t.object(
        known,
        node.namedChildren.some(
            (part) =>
                /^(?:spread_element|index_signature|mapped_type_clause)$/.test(part.type) ||
                field(part, "name")?.type === "computed_property_name" ||
                field(part, "key")?.type === "computed_property_name",
        ),
    );
}

function exportNames(clause, declare) {
    for (const part of named(clause)) {
        const name = field(part, "name"),
            alias = field(part, "alias");
        declare.label(alias);
        if (field(clause.parent, "source")) declare.label(name);
        else {
            declare.export(unquoted((alias ?? name).text), (t) => t.of(name));
            const isExported = (statement) => {
                const own = field(statement, "declaration");
                return [own, ...named(own)].some((one) => field(one, "name")?.text === name.text);
            };
            if (
                alias &&
                !clause.parent.parent.namedChildren.some((one) => one.type === "export_statement" && isExported(one))
            )
                declare.unlisted(name.text);
        }
    }
}

const parents = (relation) => (node, declare) => {
    const types = field(node, "type_arguments");
    for (const parent of named(node))
        if (parent !== types)
            declare.parent(
                parent,
                (t) =>
                    t.with(
                        t.of(parent),
                        named(types).map((type) => t.of(type)),
                    ),
                relation,
            );
};

const hasToken = (node, type) => Boolean(node?.children.some((c) => !c.isNamed && c.type === type));
const isTypeOnlyExport = (specifier) =>
    specifier?.type === "export_specifier" &&
    (hasToken(specifier, "type") ||
        (specifier.parent?.type === "export_clause" &&
            specifier.parent.parent?.type === "export_statement" &&
            hasToken(specifier.parent.parent, "type")));

function isAsTypeMember(node) {
    if (node?.type !== "member_expression") return false;
    const obj = field(node, "object");
    return (
        (obj?.type === "as_expression" || obj?.type === "satisfies_expression") &&
        obj.namedChildren[1]?.text !== "const"
    );
}

function isExtendsMemberChain(node) {
    let cur = node;
    while (cur?.parent?.type === "member_expression" && field(cur.parent, "object") === cur) cur = cur.parent;
    return cur?.parent?.type === "extends_clause" && field(cur.parent, "value") === cur;
}

function inTypeQuery(node) {
    for (let p = node.parent; p; p = p.parent) {
        if (p.type === "type_query") return true;
        if (p.type !== "nested_identifier" && p.type !== "member_expression") return false;
    }
    return false;
}

function isTypeContext(node) {
    if (isAsTypeMember(node) || isExtendsMemberChain(node)) return true;
    for (let p = node.parent; p; p = p.parent) {
        if (p.type === "type_query" || p.type === "computed_property_name") return false;
        if (p.type === "type_predicate")
            return Boolean(field(p, "type") && node.startIndex >= field(p, "type").startIndex);
        if (p.type === "asserts") {
            const arg = p.namedChildren[0];
            return Boolean(arg && arg.type !== "identifier" && node.startIndex >= arg.startIndex);
        }
        if (p.type === "import_alias")
            return Boolean(p.namedChildren[1] && node.startIndex >= p.namedChildren[1].startIndex);
        if (p.type === "type_assertion")
            return Boolean(p.namedChildren[0] && node.endIndex <= p.namedChildren[0].endIndex);
        if (TYPES.has(p.type) || p.type === "extends_type_clause") return true;
        if (
            (p.type === "as_expression" || p.type === "satisfies_expression") &&
            p.namedChildren[1] &&
            node.startIndex >= p.namedChildren[1].startIndex
        )
            return true;
        if (p.type === "export_specifier") return isTypeOnlyExport(p);
    }
    return false;
}

export const typescript = {
    scopes: Object.fromEntries([
        ...kindsOf("class", CLASSES),
        ...kindsOf("function", FUNCTIONS),
        ...kindsOf(
            "block",
            BLOCKS.filter((t) => t !== "statement_block"),
        ),
        ["statement_block", (node) => (/^(?:internal_module|module)$/.test(node.parent?.type) ? null : "block")],
        ["class_static_block", "function"],
        ["public_field_definition", (node) => (typescript.isStatic(node) ? "function" : null)],
        ["internal_module", "module"],
        ["module", "module"],
    ]),
    names: new Set(["identifier", "type_identifier", "shorthand_property_identifier", "private_property_identifier"]),
    typeNames: new Set(["type_identifier"]),
    isTypeName: (node) =>
        node.type === "type_identifier" ||
        isExtendsMemberChain(node) ||
        (node.parent?.type === "nested_type_identifier" && field(node.parent, "module") === node) ||
        (node.parent?.type === "nested_identifier" &&
            !inTypeQuery(node) &&
            (field(node.parent, "property") === node || field(node.parent, "object") === node)) ||
        (isTypeOnlyExport(node.parent) && field(node.parent, "name") === node) ||
        (node.parent?.type === "member_expression" && isTypeContext(node.parent)),
    access: {
        member_expression: ["object", "property"],
        nested_identifier: ["object", "property"],
        nested_type_identifier: ["module", "name"],
    },
    calls: { call_expression: "function", new_expression: "constructor" },
    skip: new Set(["import_statement", "jsx_closing_element"]),
    builtins: new Set(),
    outsideMembers: {
        ...COMMON_MEMBERS,
        ...each("forEach", ({ args }) => ({ ...OUTSIDE, takes: args.length === 2 ? args.toReversed() : args })),
        ...each("catch finally", (value) => ({ ...value, takes: [] })),
        ...each("then", ({ args }) => ({ ...OUTSIDE, isPromise: true, args: [null], takes: args })),
    },
    hasExports: true,
    callKwArgs(call) {
        const args = named(field(call, "arguments"));
        const keys = [];
        for (const arg of args) {
            if (arg.type !== "object") continue;
            if (arg.namedChildren.some((c) => c.type === "spread_element")) continue;
            for (const part of named(arg)) {
                const k = field(part, "key") ?? (part.type === "shorthand_property_identifier" ? part : null);
                if (!k || k.type === "computed_property_name") continue;
                const txt = unquoted(k.text);
                if (txt && !keys.includes(txt)) keys.push(txt);
            }
        }
        return keys.length ? keys : null;
    },
    isType: (node) => TYPES.has(node.type),
    definitionOf,
    sourceOf(node) {
        if (node.type !== "decorator") return null;
        let next =
            node.parent.type === "class_body"
                ? node.nextNamedSibling
                : (field(node.parent, "declaration") ?? node.parent);
        while (next?.type === "decorator") next = next.nextNamedSibling;
        return next;
    },
    resultOf(node, t) {
        const explicit =
            field(node, "return_type") ??
            (/^construct/.test(node.type) ? field(node, "type") : documented(node, "return", t));
        if (explicit != null) return explicit;
        if (!hasToken(node, "async")) return null;
        const terms = returned(node)
            .filter((value) => value && !/^(?:null|undefined|void)$/.test(value.type))
            .map((value) => t.of(value));
        const known = t.any(terms);
        if (known == null) return null;
        return t.promise(terms.includes(null) ? t.guess(known) : known);
    },
    isStatic(node) {
        const member = definitionOf(node);
        return (
            member.type === "class_static_block" ||
            (member.parent.type === "class_body" ? member.children.some(({ type }) => type === "static") : null)
        );
    },
    declaredType: (node) => (definitionOf(node) === node ? null : field(definitionOf(node), "type")),
    returned,

    declare: {
        variable_declarator(node, declare) {
            const name = field(node, "name"),
                type = field(node, "type"),
                value = field(node, "value");
            // `const User = exports.User = class {}`
            const suffix =
                name.type === "identifier"
                    ? (declare.suffixOf(withoutParentheses(value)) ?? declare.suffixOf(node))
                    : undefined;
            const isVar = node.parent.type === "variable_declaration",
                isAlias = loadedModule(value) !== null;
            if (isVar) declare.scope = declare.scope.enclosingFunction;
            bind(name, given(node, type, value), declare, {
                isTyped: Boolean(type),
                isAlias,
                suffix,
                after: isVar ? node : null,
            });
        },
        required_parameter: declareParameter,
        optional_parameter: declareParameter,
        if_statement: declareTest,
        ternary_expression: declareTest,
        binary_expression(node, declare) {
            const operator = field(node, "operator").text;
            if (operator === "&&" || operator === "||")
                narrow(field(node, "left"), operator === "&&", field(node, "right"), declare);
            else if (operator === "in" && field(node, "left")?.type === "private_property_identifier") {
                const left = field(node, "left");
                declare.label(left);
                declare.use(left, (t) => t.get(t.of(field(node, "right")), left.text));
            }
        },
        function_declaration: declareThis,
        function_expression: declareThis,
        arrow_function: (node, declare) =>
            field(node, "parameter") &&
            declare.parameter(field(node, "parameter"), (t) => parameterOf(node, 0, t), { isTyped: false }),
        for_in_statement: (node, declare) =>
            bind(
                field(node, "left"),
                (t) =>
                    field(node, "operator").text === "of" ? t.item(t.of(field(node, "right")), "pair") : t.literal(),
                declare,
            ),
        catch_clause: (node, declare) => bind(field(node, "parameter"), () => null, declare),
        type_parameter: (node, declare) =>
            declare.typeParameter(field(node, "name"), (t) => t.of(field(node, "constraint")?.namedChildren[0])),
        infer_type: (node, declare) => declare.variable(node.namedChildren[0]),
        mapped_type_clause: (node, declare) => declare.variable(field(node, "name")),
        index_signature: (node, declare) => declare.label(field(node, "name")),
        extends_clause: parents(),
        extends_type_clause: parents(),
        implements_clause: parents(USE.IMPLEMENTS),
        enum_body(node, declare) {
            for (const one of named(node))
                if (one.type !== "comment")
                    declare.field(unquoted((field(one, "name") ?? one).text), (t) => t.literal());
        },
        public_field_definition(node, declare) {
            const name = field(node, "name");
            if (name?.type === "private_property_identifier") declare.label(name);
            declare.field(name.text, given(node, field(node, "type"), field(node, "value")), {
                isTyped: Boolean(field(node, "type")),
            });
        },
        interface_declaration(node, declare) {
            const name = field(node, "name");
            const stmtBlock = node.parent?.type === "export_statement" ? node.parent.parent : node.parent;
            const modNode = stmtBlock?.type === "statement_block" ? stmtBlock.parent : null;
            const modName =
                modNode?.type === "module" && modNode.parent?.type === "ambient_declaration"
                    ? field(modNode, "name")
                    : null;
            if (name && modName?.type === "string") declare.augment(unquoted(modName.text), name.text);
        },
        property_signature: (node, declare) =>
            node.parent.type === "interface_body" &&
            declare.field(unquoted(field(node, "name").text), (t) => t.type(field(node, "type"))),
        call_signature(node, declare) {
            if (node.parent.type === "interface_body")
                declare.signature(node.parent.scope, (t) => t.signature(node.opens));
        },
        construct_signature(node, declare) {
            if (node.parent.type === "interface_body")
                declare.signature(node.parent.scope, (t) => t.signature(node.opens));
        },
        type_alias_declaration: (node, declare) => declare.alias((t) => t.of(field(node, "value"))),
        assignment_expression(node, declare) {
            const left = field(node, "left"),
                right = field(node, "right"),
                value = (t) => t.of(right),
                object = field(left, "object"),
                { scope } = declare;
            const isNew =
                object?.type === "this"
                    ? scope.closest((s) => s.maker)
                    : object &&
                      (prototypeOf(object) ||
                          (declare.known(object)?.suffix !== undefined && declare.suffixOf(node) !== undefined));
            if (isNew) declare.label(field(left, "property")); // It gets its first value here.
            if (left.type === "identifier") declare.assign(left, value, { after: node });
            else if (left.type !== "member_expression") return;
            else if (object.type === "this") declare.field(field(left, "property").text, given(node, null, right));
            else if (left.text === WHOLE) {
                // `const app = module.exports = {}` can get members by its other name.
                exportWhole(nameOf(node) ?? right, declare);
                for (const part of right.type === "object" ? right.namedChildren : []) {
                    const name = field(part, "key") ?? part;
                    if (part.type === "pair" || part.type === "shorthand_property_identifier")
                        declare.export(unquoted(name.text), (t) => t.of(field(part, "value") ?? part));
                }
            } else if (EXPORTS.test(object.text)) {
                const suffix = declare.suffixOf(node),
                    isName = /^(?:identifier|member_expression)$/.test(right.type);
                const knownRight = isName && right.type === "identifier" ? declare.known(right) : null;
                const isLocalAlias = Boolean(knownRight && knownRight.suffix === undefined && !knownRight.isAlias);
                const own = (t) => (isLocalAlias ? t.def(suffix) : t.first([isName ? value(t) : null, t.def(suffix)]));
                declare.export(field(left, "property").text, suffix === undefined ? value : own, {
                    isMember: true,
                    type: { suffix, value },
                });
            } else declare.member(prototypeOf(object) ?? object, field(left, "property").text, value);
        },
        augmented_assignment_expression(node, declare) {
            const left = field(node, "left");
            if (left.type === "identifier" && /^(?:\?\?|\|\|)=$/.test(field(node, "operator").text))
                declare.assign(left, (t) => t.of(field(node, "right")), { after: node });
        },
        subscript_expression(node, declare) {
            if (field(node, "index").type === "string") declare.use(field(node, "index"), (t) => t.of(node));
        },
        call_expression(node, declare) {
            const called = field(node, "function");
            if (loadedModule(called) !== null) declare.use(called, (t) => t.of(called)); // `require("./log")("app")`
            const [to, ...from] = called.text === "Object.assign" ? named(field(node, "arguments")) : [],
                { scope } = declare;
            if (/^(?:module\.)?exports$/.test(to?.text) && !scope.exports?.some(({ name }) => name === WHOLE))
                exportWhole(from.length === 1 ? from[0] : null, declare);
        },
        export_statement(node, declare) {
            const [, kind] = /^export\s*(default\b|=)/.exec(node.text) ?? [];
            const clause = node.namedChildren.find((c) => c.type === "export_clause"),
                value = field(node, "declaration") ?? field(node, "value") ?? node.namedChildren[0];
            if (clause) exportNames(clause, declare);
            else if (!field(node, "source") && kind) declare.export(kind === "=" ? WHOLE : kind, (t) => t.of(value));
        },
        namespace_export: (node, declare) => declare.label(node.namedChildren[0]),
        import_alias(node, declare) {
            if (node.namedChildren[1]?.type !== "import_require_clause")
                declare.variable(node.namedChildren[0], (t) => t.of(node.namedChildren[1]), { isAlias: true });
        },
        jsx_attribute: (node, declare) => declare.use(node.namedChildren[0], (t) => attribute(node, t)),
        pair: (node, declare) => key(field(node, "key"), node.parent, declare),
        shorthand_property_identifier: (node, declare) => key(node, node.parent, declare),
        method_definition: (node, declare) => {
            if (node.parent.type === "object") {
                key(field(node, "name"), node.parent, declare);
                declare.receiver((t) => t.of(node.parent));
            }
        },
        jsx_opening_element: tag,
        jsx_self_closing_element: tag,
    },

    terms: Object.fromEntries(
        [
            ...[...FUNCTIONS, ...CLASSES].map((type) => [type, (node, t) => t.definition(node)]),
            ...[
                "type_annotation",
                "opting_type_annotation",
                "adding_type_annotation",
                "omitting_type_annotation",
                "asserts_annotation",
                "asserts",
                "parenthesized_type",
                "parenthesized_expression",
                "non_null_expression",
                "readonly_type",
                "optional_type",
                "rest_type",
            ].map((type) => [type, inner]),
            ...[
                "string",
                "template_string",
                "number",
                "regex",
                "true",
                "false",
                "literal_type",
                "template_literal_type",
                "unary_expression",
            ].map((type) => [type, literal]),
            ...["object", "object_type"].map((type) => [type, members]),
            ...["this", "this_type"].map((type) => [type, (node, t) => t.self(node.scope)]),
            ...["conditional_type", "ternary_expression"].map((type) => [
                type,
                (node, t) => t.any([t.of(field(node, "consequence")), t.of(field(node, "alternative"))]),
            ]),
            ...["union_type", "intersection_type"].map((type) => [
                type,
                (node, t) => t.any(node.namedChildren.map((part) => t.of(part))),
            ]),
            [
                "as_expression",
                (node, t) =>
                    node.namedChildren[1] && node.namedChildren[1].text !== "const"
                        ? t.type(node.namedChildren[1])
                        : inner(node, t),
            ],
            [
                "satisfies_expression",
                (node, t) =>
                    node.namedChildren[1] ? t.otherwise(inner(node, t), t.type(node.namedChildren[1])) : inner(node, t),
            ],
            ...["array", "array_type"].map((type) => [
                type,
                (node, t) => t.with(t.literal(), node.namedChildren[0] ? [inner(node, t)] : []),
            ]),
        ].concat(
            Object.entries({
                super: (node, t) => t.super(node.scope),
                predefined_type: (node, t) => (/^(?:any|unknown)$/.test(node.text) ? null : t.literal()),
                generic_type(node, t) {
                    const name = field(node, "name"),
                        args = named(field(node, "type_arguments"));
                    if (name.text === "Awaited" && args[0]) return t.awaited(t.of(args[0]));
                    if (name.text === "ReturnType" && args[0]) return t.call(t.of(args[0]));
                    if (name.text === "InstanceType" && args[0]) return t.made(t.of(args[0]));
                    if (name.text === "Parameters" && args[0]) return t.of(args[0]);
                    return WRAPPERS.test(name.text) ? t.of(args[0]) : typed(name, args, t);
                },
                instantiation_expression(node, t) {
                    const expr = node.namedChildren[0],
                        args = named(field(node, "type_arguments")).map((a) => t.of(a));
                    return isAsTypeMember(expr) ? t.instance(t.with(t.of(expr), args)) : t.with(t.of(expr), args);
                },
                type_assertion: (node, t) => t.type(node.namedChildren[0]?.namedChildren[0]),
                member_expression(node, t) {
                    if (prototypeOf(node)) return t.made(t.of(prototypeOf(node)));
                    if (isAsTypeMember(node))
                        return t.get(t.of(field(node, "object").namedChildren[1]), field(node, "property").text, true);
                    const obj = field(node, "object"),
                        base = isAsTypeMember(withoutParentheses(obj)) ? t.instance(t.of(obj)) : t.of(obj);
                    return t.get(base, field(node, "property").text, t.isTypeName(field(node, "property")));
                },
                await_expression: (node, t) => t.awaited(inner(node, t)),
                type_predicate_annotation: inner,
                type_predicate: (node, t) => t.object([[PREDICATE, t.of(field(node, "type"))]]),
                tuple_type: (node, t) => t.tuple(node.namedChildren.map((part) => t.of(field(part, "type") ?? part))),
                lookup_type(node, t) {
                    const [base, idx] = node.namedChildren;
                    if (idx?.type !== "literal_type") return null;
                    if (
                        base?.type === "generic_type" &&
                        field(base, "name")?.text === "Parameters" &&
                        /^\d+$/.test(idx.text)
                    ) {
                        const arg = named(field(base, "type_arguments"))[0];
                        return arg ? t.parameter(t.of(arg), Number(idx.text)) : null;
                    }
                    const key = unquoted(idx.text);
                    return t.otherwise(t.get(t.instance(t.of(base)), key), t.get(t.of(base), key, true));
                },
                assignment_expression: (node, t) => t.of(field(node, "right")),
                type_query: (node, t) => t.itself(inner(node, t)),
                new_expression: (node, t) => t.exactly(madeBy(node, t)),
                binary_expression(node, t) {
                    const operator = field(node, "operator").text;
                    if (operator === "|" && isAsTypeMember(field(node, "left")))
                        return t.instance(t.of(field(node, "left")));
                    if (!/^(?:\?\?|\|\||&&)$/.test(operator)) return t.literal();
                    return t.any([operator === "&&" ? null : t.of(field(node, "left")), t.of(field(node, "right"))]);
                },
                subscript_expression(node, t) {
                    const of = t.of(field(node, "object")),
                        index = field(node, "index");
                    return index.type === "string" ? t.get(of, unquoted(index.text)) : t.item(of);
                },
                call_expression(node, t) {
                    const specifier = loadedModule(node),
                        of = field(node, "function");
                    if (specifier !== null)
                        return of.text === "require"
                            ? t.module(specifier, WHOLE)
                            : isPromise(node)
                              ? t.promise(t.itself(t.module(specifier)))
                              : t.module(specifier);
                    const called = t.of(of),
                        args = named(field(node, "arguments")),
                        types = named(field(node, "type_arguments")).map((type) => t.of(type));
                    if (args.length >= 1 && /^Object\.(?:freeze|seal)$/.test(of.text)) return t.of(args[0]);
                    if (of.text === "Promise.all" && args[0]?.type === "array")
                        return t.promise(t.tuple(args[0].namedChildren.map((part) => t.awaited(t.of(part)))));
                    const result = t.call(t.with(called, types), args.length),
                        [value] = !types.length && HOOKS.test(of.text) ? args.map((arg) => t.of(arg)) : [];
                    if (value == null) return mapped(result, field(of, "property")?.text, args[0], t);
                    const held = /useContext$/.test(of.text) ? t.item(value) : t.otherwise(t.call(value, 0), value);
                    return t.otherwise(result, t.call(t.with(called, [held]), args.length));
                },
            }),
        ),
    ),
};

/** A type with type arguments. */
const typed = (name, args, t) =>
    args.length && /^Promise/.test(name.text)
        ? t.promise(t.of(args[0]))
        : t.with(
              t.of(name),
              args.map((type) => t.of(type)),
          );

const madeBy = (node, t) =>
    t.made(
        typed(field(node, "constructor"), named(field(node, "type_arguments")), t),
        named(field(node, "arguments")).length,
    );

/** What a file exports as a whole, with the members that it adds to that. */
function exportWhole(node, declare) {
    const { scope } = declare;
    declare.export(WHOLE, (t) =>
        t.extended(
            t.of(node) ?? t.object([], true),
            scope.exports.filter(({ isMember }) => isMember).map(({ name, value }) => [name, value]),
        ),
    );
}

/** A name in `{ name: value }` is a use of that member of the type that the code expects there. */
function key(name, object, declare) {
    if (name.type !== "computed_property_name")
        declare.use(name, (t) => t.get(expected(object, t), unquoted(name.text)));
}

/** The property that `<Button size={2}>` gives to its component. */
function attribute(node, t) {
    const element = field(node.parent, "name");
    return /^[a-z]/.test(element.text) ? null : t.get(t.parameter(t.of(element), 0), node.namedChildren[0].text);
}

/** `<div>` is not a use of a name. */
function tag(node, declare) {
    const name = field(node, "name");
    if (name?.type === "identifier" && /^[a-z]/.test(name.text)) declare.label(name);
}
