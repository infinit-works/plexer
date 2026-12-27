/**
 * How PHP names, types and calls things. Variables and properties keep their `$`, which tells them from functions and
 * methods.
 */
import { USE } from "./collect.js";
import { child, field, named, positionOf, returnedIn } from "./nodes.js";
import { COMMON_MEMBERS, each, elements } from "./outside.js";

const NAME = /^(?:qualified_|relative_)?name$/;
const LEAVES = /^(?:return|continue|break|exit)_statement$|^throw_expression$/;
const INSIDE_BRACKETS = String.raw`<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)*>|\([^()]*\)|\{[^{}]*\}`;
/** A type in a comment has spaces only inside brackets: `Collection<int, User>`. */
const TYPE = String.raw`((?:[^\s<({]|${INSIDE_BRACKETS})+)`;
const WITHOUT_MEMBERS =
    /^(?:array|bool|callable|false|float|int|iterable|list|mixed|never|null|object|string|true|void|\w+-[\w-]+)$/;
/**
 * Functions of the language that return the list they get, that return one of its items, or that pass each item to
 * another function.
 */
const SAME_LIST = /^\\?array_(?:diff|filter|intersect|merge|reverse|slice|unique|values)$/;
const ONE_ITEM = /^\\?(?:array_(?:find|pop|shift)|current|end|next|prev|reset)$/;
const EACH_ITEM = /^\\?(?:array_(?:all|any|filter|find|map|walk)|u[ak]?sort)$/;

const inner = (node, t) => t.of(node.namedChildren.at(-1));
const right = (node, t) => t.of(field(node, "right"));
const either = (node, t) => t.any([t.of(field(node, "left")), right(node, t)]);
const listOf = (item, t) => (item == null ? null : t.with(t.literal(), [item]));

/** An array whose keys are known, as pairs of a key and a value: each has a type of its own. */
function arrayOf(pairs, t) {
    const known = pairs.filter(([key, value]) => key != null && value != null);
    return known.length ? t.with(t.object(known), [t.any(known.map(([, value]) => value))]) : null;
}

/** The text of a key such as `'user'`, or undefined. */
const keyOf = (node) => (/string$/.test(node?.type) ? node.text.slice(1, -1) : undefined);
const valueAt = (of, index, t) =>
    index?.type === "integer"
        ? t.at(of, Number(index.text))
        : keyOf(index) === undefined
          ? t.item(of)
          : t.at(of, keyOf(index));

const argumentsOf = (call) => named(field(call, "arguments"));
/** `save(...)` is the function itself, not a call of it. */
const isReference = (call) => argumentsOf(call)[0]?.type === "variadic_placeholder";
const methodName = (call) => (field(call, "name").type === "name" ? field(call, "name") : null);

/** `User`, `Support\Clock`, `\App\User` or `namespace\User`, as the code at `node` means it. */
function fromName(text, node, t) {
    const [first, ...rest] = text.split("\\");
    if (!first || first === "namespace")
        return t.global([first && node.scope.namespace, ...rest].filter(Boolean).join("."));
    return rest.reduce((of, name) => t.get(of, name), t.named(first, node.scope, node.startIndex, true));
}

/** Whether a name stands for a class or a function. Others belong to constants, labels and named arguments. */
function isUse(node) {
    switch (node.parent.type) {
        case "named_type":
        case "base_clause":
        case "class_interface_clause":
        case "use_declaration":
        case "attribute":
        case "object_creation_expression":
        case "function_call_expression":
            return true;
        case "class_constant_access_expression":
        case "scoped_call_expression":
        case "scoped_property_access_expression":
            return !node.previousSibling;
        case "binary_expression":
            return node.previousSibling?.type === "instanceof";
        default:
            return false;
    }
}

/** What a comment says with a tag, as in `@param User[] $users`. */
function tags(comment, tag) {
    if (comment?.type !== "comment") return [];
    return Array.from(
        comment.text.matchAll(new RegExp(String.raw`@${tag}\s+${TYPE}(?:\s+&?(?:\.{3})?(\$\w+))?`, "g")),
        ([, type, name]) => ({ type, name, comment }),
    );
}

/** The same for the comment before a definition or a statement. */
const documented = (node, tag, name) =>
    tags(node.previousSibling, tag).find((one) => !name || one.name === name || (tag === "var" && !one.name));

/** A part of `array{user: User, role?: Role}`. Parts without a name go by their position. */
const SHAPE_PART = /^[\s*]*(?:["']?([\w-]+)["']?\??:)?(.+)$/s;

function documentedType({ type: text, comment }, t) {
    const parts = (of, separator) => of.match(new RegExp(`(?:[^${separator}<({]|${INSIDE_BRACKETS})+`, "g")) ?? [];
    const read = (part) => documentedType({ type: part.trim(), comment }, t),
        union = parts(text, "|");
    if (union.length > 1) return t.any(union.map(read));
    if (text.endsWith("[]")) return listOf(read(text.slice(0, -2)), t);
    if (text.startsWith("(")) return read(text.slice(1, -1));
    const [, shape] = /^\??(?:array|list)\{(.*)\}$/s.exec(text) ?? [];
    if (shape !== undefined)
        return arrayOf(
            parts(shape, ",")
                .map((part) => SHAPE_PART.exec(part))
                .filter(Boolean)
                .map(([, key, type], i) => [key ?? String(i), read(type)]),
            t,
        );
    const [, name, inside] = /^\??(\$this|[\w\\-]+)(?:<(.+)>)?$/s.exec(text) ?? [];
    const types = inside ? parts(inside, ",").map(read) : [];
    if (!name || WITHOUT_MEMBERS.test(name)) return listOf(types.at(-1), t);
    return t.with(fromName(name === "$this" ? "static" : name, comment, t), types);
}

/** The comment counts when the code has no type, or one that does not say what is inside: `array` or `Collection`. */
const isInComment = (type, found) =>
    Boolean(found) &&
    (!type ||
        type.type === "primitive_type" ||
        type.namedChildren[0]?.type === "primitive_type" ||
        /[<[]/.test(found.type));
const typeFrom = (type, found, t) => (isInComment(type, found) ? t.instance(documentedType(found, t)) : t.type(type));

/** The value of a variable. Of all functions, only an arrow function sees the variables around it. */
function variable(node, t, scope = node.scope) {
    if (node.text === "$this") return t.self(scope);
    const binding = t.lookup(node.text, scope, node.startIndex);
    const home = scope.closest((one) => one === binding?.scope || one.node?.type !== "arrow_function");
    return binding?.scope === home ? t.valueOf(node.text, binding, node.startIndex) : null;
}

/**
 * Gives a variable a value. One that a closure takes by reference, as with `use (&$found)`, can have it outside of the
 * closure too.
 */
function setVariable(name, value, declare, after) {
    declare.variable(name, value, { after });
    for (let { scope } = declare; scope.references?.has(name.text); scope = scope.parent) {
        const before = scope.parent.names.get(name.text)?.findLast((one) => !one.isNarrowed);
        scope.parent.bind(name.text, {
            start: name.startIndex,
            scope: scope.parent,
            value: (t) => t.any([before && t.bound(before), value(t)]),
        });
    }
}

/** Gives what is on the left of `=`, or after `as` in a loop, its part of the value. */
function bind(target, value, declare, after) {
    const [first] = target.namedChildren;
    switch (target.type) {
        case "variable_name":
            setVariable(target, value, declare, after);
            break;
        case "by_ref":
            bind(first, value, declare, after);
            break;
        case "member_access_expression":
            if (first.text === "$this") declare.field(`$${field(target, "name").text}`, value);
            break;
        case "scoped_property_access_expression":
            if (/^(?:self|static)$/.test(first.text)) declare.field(field(target, "name").text, value);
            break;
        case "subscript_expression": {
            // `$users[] = $user`
            const key = keyOf(target.namedChildren[1]),
                list = (t) => (key === undefined ? listOf(value(t), t) : arrayOf([[key, value(t)]], t));
            const both = (t) => {
                const values = [t.of(first), list(t)];
                return key === undefined ? t.first(values) : t.any(values);
            };
            bind(first, first.type === "variable_name" ? both : list, declare, after);
            break;
        }
        case "list_literal": {
            for (const one of target.namedChildren) {
                const sign = one.previousSibling,
                    hasKey = sign?.type === "=>";
                bind(
                    one,
                    (t) => (hasKey ? valueAt(value(t), sign.previousSibling, t) : t.at(value(t), positionOf(one))),
                    declare,
                    after,
                );
            }
        }
    }
}

function assign(node, declare) {
    const left = field(node, "left"),
        found = documented(node.parent, "var", left.text);
    const value = left.type === "variable_name" ? node : field(node, "right"); // The value of `$this->log ??= …` can't start from itself.
    bind(left, (t) => (found ? typeFrom(null, found, t) : t.of(value)), declare, node);
}

/** A parameter without a type gets what the called function passes to it. */
function passedTo(closure, position, t) {
    const { parent: argument } = closure;
    if (argument.type !== "argument") return null;
    const all = argument.parent.namedChildren,
        call = argument.parent.parent,
        called = field(call, "function");
    if (called && EACH_ITEM.test(called.text)) return t.item(t.of(all.find((one) => one !== argument)));
    return t.parameter(called ? t.of(called) : t.accessOf(call) && t.called(call), all.indexOf(argument), position);
}

function declareParameter(node, declare) {
    const { scope } = declare,
        name = field(node, "name"),
        list = node.parent;
    const found = documented(node, "var") ?? documented(list.parent, "param", name.text);
    const value = (t) =>
        typeFrom(field(node, "type"), found, t) ?? passedTo(scope.node, list.namedChildren.indexOf(node), t);
    declare.parameter(name, node.type === "variadic_parameter" ? (t) => listOf(value(t), t) : value);
    if (node.type === "property_promotion_parameter") declare.field(name.text, value, { isTyped: true });
}

const namesIn = (node) => named(node).filter(({ type }) => NAME.test(type));

/** The method of a trait comes before that of the parent class. */
function declareClass(node, declare) {
    const { scope } = declare,
        extended = namesIn(child(node, "base_clause"));
    const traits = named(field(node, "body"))
        .filter(({ type }) => type === "use_declaration")
        .flatMap(namesIn);
    // A comment can tell what the values of a parent are: `@implements \IteratorAggregate<int, User>`.
    const said = tags(node.previousSibling, "(?:extends|implements|use)"),
        typeOf = (name) => said.find(({ type }) => type.startsWith(`${name.text}<`));
    const declareParents = (names, relation) => {
        for (const name of names)
            declare.parent(name, (t) => (typeOf(name) ? documentedType(typeOf(name), t) : t.of(name)), relation);
    };
    declareParents(traits, USE.IMPLEMENTS);
    declareParents(extended, USE.EXTENDS);
    declareParents(namesIn(child(node, "class_interface_clause")), USE.IMPLEMENTS);
    const meanings = {
        self: (t) => t.class(scope),
        static: (t) => t.class(scope, true),
        parent: (t) => t.of(extended[0]),
    };
    for (const [name, value] of Object.entries(meanings))
        scope.bind(name, { start: 0, scope, isTypeParameter: true, isAlias: true, value });
    for (const { type: text } of tags(node.previousSibling, "(?:\\w+-)?template(?:-covariant|-contravariant)?"))
        declare.typeParameter({ text });
    for (const found of tags(node.previousSibling, "property(?:-read|-write)?"))
        if (found.name) declare.field(found.name, (t) => typeFrom(null, found, t));
}

/**
 * A call that says that its value is of a type: `assertInstanceOf(Admin::class, $user)` of PHPUnit, or `is_a($user,
 * Admin::class)`.
 */
function instanceTest(call) {
    const [first, second] = argumentsOf(call).map((one) => one.namedChildren.at(-1));
    return field(call, "name")?.text === "assertInstanceOf"
        ? [second, first]
        : field(call, "function")?.text === "is_a"
          ? [first, second]
          : [];
}

/**
 * The variables and properties that a condition gives a type when it holds, or when it does not, as `!$user instanceof
 * Admin`.
 */
function* tested(condition, holds) {
    const operator = field(condition, "left")?.nextSibling.type,
        isCall = /call_expression$/.test(condition?.type);
    const [left, type] = isCall ? instanceTest(condition) : [field(condition, "left"), field(condition, "right")];
    if (condition?.type === "parenthesized_expression") yield* tested(condition.namedChildren[0], holds);
    else if (condition?.type === "unary_op_expression" && condition.children[0].type === "!")
        yield* tested(field(condition, "argument"), !holds);
    else if (
        (isCall || operator === "instanceof") &&
        holds &&
        type &&
        /^(?:variable_name|(?:member_access|subscript)_expression)$/.test(left.type)
    )
        yield [left, type];
    else if ((holds ? /^(?:&&|and)$/ : /^(?:\|\||or)$/).test(operator))
        for (const part of [left, type]) yield* tested(part, holds);
}

function narrow(condition, holds, place, declare) {
    if (place)
        for (const [name, type] of tested(condition, holds))
            declare.narrow(name.text, (t) => t.narrowed(t.of(type), t.of(name)), place);
}

/** The code after a statement, to the end of its block. */
function restOfBlock(node) {
    let block = node.parent;
    while (!/^(?:compound_statement|colon_block|case_statement|default_statement|program)$/.test(block.type))
        block = block.parent;
    return { startIndex: node.endIndex, endIndex: block.endIndex };
}

/** What an assertion says holds after it. */
function declareAssertion(node, declare) {
    if (field(node, "name").text === "assertInstanceOf") narrow(node, true, restOfBlock(node), declare);
}

const leaves = (node) =>
    LEAVES.test(node?.type) ||
    (/^(?:compound|expression)_statement$|^colon_block$/.test(node?.type) && leaves(node.namedChildren.at(-1)));

function declareTest(node, declare) {
    const condition = field(node, "condition"),
        body = field(node, "body");
    narrow(condition, true, body, declare);
    narrow(condition, false, field(node, "alternative") ?? (leaves(body) ? restOfBlock(node) : null), declare);
}

function send(node, t) {
    const name = methodName(node)?.text,
        of = field(node, "scope") ?? field(node, "object");
    if (/^\\?Closure$/.test(of.text) && /^(?:bind|fromCallable)$/.test(name)) return t.of(argumentsOf(node)[0]);
    const result = !name ? null : isReference(node) ? t.called(node) : t.call(t.called(node));
    return name === "bindTo" ? t.first([result, t.of(of)]) : result; // Both ways of binding give the same closure back.
}

/** The type that a test gives to more than a variable, as in `$this->owner instanceof Admin`. */
function testedAt(node, t) {
    const binding = t.lookup(node.text, node.scope, node.startIndex);
    return binding && t.bound(binding);
}

const property = (node, t) =>
    testedAt(node, t) ?? (methodName(node) ? t.get(t.of(field(node, "object")), `$${field(node, "name").text}`) : null);

export const php = {
    catchAll: ["__call", "__callStatic", "__get"],
    scopes: {
        namespace_definition: (node) => (field(node, "body") ? "namespace" : null),
        class_declaration: "class",
        interface_declaration: "class",
        trait_declaration: "class",
        enum_declaration: "class",
        // `new class($this)` starts outside the class.
        declaration_list: (node) => (node.parent.type === "anonymous_class" ? "class" : null),
        function_definition: "function",
        method_declaration: "function",
        anonymous_function: "function",
        arrow_function: "function",
        property_hook: "function",
    },
    names: new Set(["name"]),
    access: {},
    sends: {
        member_call_expression: ["object", methodName],
        nullsafe_member_call_expression: ["object", methodName],
        scoped_call_expression: ["scope", methodName],
    },
    calls: { function_call_expression: "function", object_creation_expression: 0 },
    skip: new Set(["variable_name", "qualified_name", "relative_name", "namespace_use_declaration", "comment"]),
    readsComments: true,
    builtins: new Set(["self", "static", "parent"]),
    namespaceOf: (node) => field(node, "name")?.text.replaceAll("\\", ".") ?? "",
    definitionOf: (node) => (node.type === "declaration_list" ? node.parent : node),
    isType: (node) => node.type === "named_type" && node.parent.type !== "type_list",
    isTypeName: (node) => node.parent.type !== "function_call_expression",
    resultOf(node) {
        const type = field(node, "return_type"),
            found = documented(node, "return");
        return isInComment(type, found) ? found.comment : type;
    },
    returned: (node) => (node.type === "arrow_function" ? [field(node, "body")] : returnedIn(field(node, "body"))),
    /** A function that the namespace does not have is one of the top level. That does not go for a class. */
    outsideMembers: { ...COMMON_MEMBERS, ...each("all getArrayCopy getIterator toArray", elements) },
    visibleSpaces: (namespace, isType) => (isType || !namespace ? [namespace] : [namespace, ""]),
    isDynamic: true,
    callMember: "__invoke",
    sharesNames: true,

    declare: {
        namespace_definition: (node, declare) => {
            if (!field(node, "body")) declare.namespace(php.namespaceOf(node));
        },
        namespace_use_declaration(node, declare) {
            const group = field(node, "body"),
                prefix = group ? `${child(node, "namespace_name").text}\\` : "";
            for (const clause of named(group ?? node)) {
                const path = `${prefix}${clause.namedChildren[0].text}`.replace(/^\\/, "").split("\\");
                declare.imported(field(clause, "alias")?.text ?? path.at(-1), (t) => t.global(path.join(".")));
            }
        },
        name: (node, declare) => {
            if (!isUse(node)) declare.label(node);
        },
        qualified_name: (node, declare) => {
            if (isUse(node)) declare.use(node, (t) => t.of(node));
        },
        relative_name: (node, declare) => php.declare.qualified_name(node, declare),
        class_declaration: declareClass,
        interface_declaration: declareClass,
        trait_declaration: declareClass,
        declaration_list: (node, declare) => {
            if (node.parent.type === "anonymous_class") declareClass(node.parent, declare);
        },
        enum_declaration(node, declare) {
            const { scope } = declare,
                one = (t) => t.instance(t.class(scope));
            declareClass(node, declare);
            for (const name of ["from", "tryFrom"]) declare.field(name, (t) => t.function([], one(t)));
            declare.field("cases", (t) => t.function([], listOf(one(t), t)));
        },
        enum_case: (node, declare) => {
            const { scope } = declare;
            declare.field(field(node, "name").text, (t) => t.instance(t.class(scope)));
        },
        use_as_clause(node, declare) {
            // `use Slugs { slug as protected plainSlug; }`
            const [method] = node.namedChildren,
                alias = node.namedChildren.at(-1),
                traits = namesIn(node.parent.parent);
            if (alias.type === "name")
                declare.field(alias.text, (t) =>
                    method.type === "name"
                        ? t.first(traits.map((trait) => t.get(t.of(trait), method.text)))
                        : t.of(method),
                );
        },
        const_element: (node, declare) => declare.field(node.namedChildren[0].text, (t) => t.of(node.namedChildren[1])),
        property_element: (node, declare) =>
            declare.field(
                field(node, "name").text,
                (t) =>
                    typeFrom(field(node.parent, "type"), documented(node.parent, "var", field(node, "name").text), t),
                { isTyped: true },
            ),
        simple_parameter: declareParameter,
        variadic_parameter: declareParameter,
        property_promotion_parameter: declareParameter,
        anonymous_function_use_clause(node, declare) {
            const { scope } = declare;
            for (const one of node.namedChildren) {
                const name = one.type === "by_ref" ? one.namedChildren[0] : one;
                declare.variable(name, (t) => variable(name, t, scope.parent));
                if (name !== one) (scope.references ??= new Set()).add(name.text);
            }
        },
        assignment_expression: assign,
        reference_assignment_expression: assign,
        augmented_assignment_expression: (node, declare) => {
            if (node.children[1].type === "??=") assign(node, declare);
        },
        static_variable_declaration: (node, declare) =>
            declare.variable(field(node, "name"), (t) => t.of(field(node, "value"))),
        foreach_statement(node, declare) {
            const [list, target] = node.namedChildren,
                one = target.type === "pair" ? target.namedChildren[1] : target,
                found = documented(node, "var", one.text);
            const each = (t) => t.first([t.item(t.call(t.get(t.of(list), "getIterator"))), t.item(t.of(list))]);
            bind(one, (t) => (found ? typeFrom(null, found, t) : each(t)), declare);
        },
        catch_clause: (node, declare) => {
            if (field(node, "name"))
                declare.variable(field(node, "name"), (t) =>
                    t.any(named(field(node, "type")).map((type) => t.type(type))),
                );
        },
        comment(node, declare) {
            // `/** @var User $user */` at the top of a template.
            for (const found of tags(node, "var"))
                if (found.name)
                    declare.narrow(found.name, (t) => typeFrom(null, found, t), { startIndex: node.endIndex });
        },
        if_statement: declareTest,
        else_if_clause: declareTest,
        while_statement: declareTest,
        conditional_expression: declareTest,
        binary_expression: (node, declare) =>
            narrow(field(node, "left"), !/^(?:\|\||or)$/.test(node.children[1].type), field(node, "right"), declare),
        match_conditional_expression(node, declare) {
            const [condition, ...others] = field(node, "conditional_expressions").namedChildren;
            if (!others.length) narrow(condition, true, field(node, "return_expression"), declare);
        },
        scoped_call_expression: declareAssertion,
        member_call_expression: declareAssertion,
        object_creation_expression(node, declare) {
            // `new self()` uses the class, other places of `self` do not.
            const [type] = node.namedChildren;
            if (php.builtins.has(type.text)) declare.use(type, (t) => t.of(type));
        },
        function_call_expression(node, declare) {
            const called = field(node, "function");
            if (called.text === "assert")
                narrow(argumentsOf(node)[0]?.namedChildren[0], true, restOfBlock(node), declare);
            if (!NAME.test(called.type)) declare.use(called, (t) => t.of(called));
        },
        array_creation_expression(node, declare) {
            // `[UserController::class, 'show']` and `[$this, 'show']` are methods.
            const [of, name, ...others] = node.namedChildren.map((one) => one.namedChildren.at(-1));
            const isMethod = !others.length && /string$/.test(name?.type) && /^\$this$|::class$/.test(of.text);
            if (isMethod) declare.use(name, (t) => t.get(t.of(of), name.text.slice(1, -1)));
        },
    },

    terms: {
        variable_name: (node, t) => variable(node, t),
        qualified_name: (node, t) => fromName(node.text, node, t),
        relative_name: (node, t) => fromName(node.text, node, t),
        relative_scope: (node, t) => fromName(node.text, node, t),
        named_type: inner,
        optional_type: inner,
        union_type: (node, t) => t.any(node.namedChildren.map((type) => t.of(type))),
        intersection_type: (node, t) =>
            node.namedChildren.map((type) => t.type(type)).reduce((before, type) => t.narrowed(before, type)),
        comment: (node, t) => documentedType(tags(node, "return")[0], t),
        member_access_expression: property,
        nullsafe_member_access_expression: property,
        scoped_property_access_expression: (node, t) => t.get(t.of(field(node, "scope")), field(node, "name").text),
        class_constant_access_expression(node, t) {
            const [of, name] = node.namedChildren;
            return name.text === "class" ? t.of(of) : t.get(t.of(of), name.text);
        },
        member_call_expression: send,
        nullsafe_member_call_expression: send,
        scoped_call_expression: send,
        function_call_expression(node, t) {
            const called = field(node, "function"),
                [first] = argumentsOf(node);
            if (isReference(node)) return t.of(called);
            if (SAME_LIST.test(called.text)) return t.of(first);
            if (ONE_ITEM.test(called.text)) return t.item(t.of(first));
            return called.text === "array_map" ? listOf(t.call(t.of(first)), t) : t.call(t.of(called));
        },
        object_creation_expression(node, t) {
            const [type] = node.namedChildren;
            return type.type === "anonymous_class" ? t.instance(t.definition(type)) : t.call(t.of(type));
        },
        anonymous_function: (node, t) => t.definition(node),
        arrow_function: (node, t) => t.definition(node),
        array_creation_expression(node, t) {
            const items = node.namedChildren.map((one) => t.of(one)),
                keys = node.namedChildren.map(({ namedChildren: [key, value] }) => value && key);
            if (new Set(items).size < 2) return listOf(items[0], t);
            return keys.some(Boolean)
                ? arrayOf(
                      items.map((item, i) => [keyOf(keys[i]), item]),
                      t,
                  )
                : t.tuple(items);
        },
        array_element_initializer: inner,
        variadic_unpacking: (node, t) => t.item(inner(node, t)),
        subscript_expression(node, t) {
            const [of, index] = node.namedChildren;
            return testedAt(node, t) ?? valueAt(t.of(of), index, t);
        },
        argument: inner,
        by_ref: inner,
        clone_expression: inner,
        error_suppression_expression: inner,
        parenthesized_expression: inner,
        assignment_expression: right,
        reference_assignment_expression: right,
        augmented_assignment_expression: (node, t) => (node.children[1].type === "??=" ? either(node, t) : null),
        binary_expression: (node, t) => (node.children[1].type === "??" ? either(node, t) : null),
        conditional_expression: (node, t) =>
            t.any([t.of(field(node, "body") ?? field(node, "condition")), t.of(field(node, "alternative"))]),
        match_expression: (node, t) =>
            t.any(field(node, "body").namedChildren.map((arm) => t.of(field(arm, "return_expression")))),
    },
};
