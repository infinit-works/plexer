/** How Kotlin names, types and calls things. */
import { USE } from "./collect.js";
import { child, inner, named } from "./nodes.js";
import {
    always,
    COMMON_MEMBERS,
    each,
    element,
    entry,
    grouped,
    guessed,
    key,
    listOf,
    nothing,
    others,
    outside,
    pairs,
    parts,
    same,
} from "./outside.js";

const LITERALS = {
    string_literal: "String",
    character_literal: "Char",
    integer_literal: "Int",
    hex_literal: "Int",
    bin_literal: "Int",
    long_literal: "Long",
    unsigned_literal: "UInt",
    real_literal: "Double",
    ...Object.fromEntries(
        [
            "boolean_literal",
            "check_expression",
            "comparison_expression",
            "equality_expression",
            "conjunction_expression",
            "disjunction_expression",
        ].map((type) => [type, "Boolean"]),
    ),
};
const COLLECTION = ["Collection", "Iterable"],
    NUMBERS = ["Byte", "Short", "Int", "Long", "Float", "Double"];
const table = (names, value) => Object.fromEntries(names.map((name) => [name, value(name)]));
const OUTSIDE_TYPES = {
    ...table(NUMBERS, () => ["Number", "Comparable"]),
    ...table(
        [...NUMBERS, "Boolean", "Char"].map((name) => `${name}Array`),
        () => [],
    ),
    ...always("Any CharSequence Comparable Iterable Map Number", []),
    Boolean: ["Comparable"],
    Char: ["Comparable"],
    String: ["CharSequence", "Comparable"],
    Collection: ["Iterable"],
    List: COLLECTION,
    Set: COLLECTION,
    MutableList: ["List", "MutableCollection", ...COLLECTION],
    MutableSet: ["Set", "MutableCollection", ...COLLECTION],
    MutableMap: ["Map"],
};

const isNumber = ({ name }) => NUMBERS.includes(name);
const itemOf = ({ name, args }) => {
    const [, item] = /^(\w+)Array$/.exec(name) ?? [];
    return item ? outside(item) : name === "String" ? outside("Char") : (args?.at(-1) ?? null);
};
/** A calculation with an `Int` and a `Long` gives a `Long`. */
const calculated = (one) => (other) =>
    isNumber(other ?? {})
        ? outside(NUMBERS[Math.max(NUMBERS.indexOf("Int"), NUMBERS.indexOf(one.name), NUMBERS.indexOf(other.name))])
        : { isOutside: true };
/** What common members of numbers, strings and lists give. */
const OUTSIDE_MEMBERS = {
    ...COMMON_MEMBERS,
    ...each(
        "await firstOrNull getAndSet getOrElse getOrNull getOrPut getOrThrow getValue lastOrNull maxBy maxByOrNull minBy minByOrNull random removeAt removeFirst removeLast second single singleOrNull",
        element,
    ),
    ...each("asIterable asReversed asSequence toMutableMap toMutableSet toSet", same),
    ...each("first", (value) => (value.args.length === 2 ? key(value) : element(value))),
    ...each("chunked windowed", parts),
    ...each(
        "groupBy",
        grouped((value) => outside("Map", null, pairs(value))),
    ),
    ...each("partition", (value) => outside("Pair", pairs(value), pairs(value))),
    ...each("forEachIndexed mapIndexed", (value) => ({ ...nothing(), takes: [outside("Int"), entry(value)] })),
    ...each("flatten", ({ args: [list] }) => (list?.isOutside && list.args ? listOf(list.args.at(-1)) : null)),
    ...each("withIndex", (value) => listOf(listOf(outside("Int"), entry(value)))),
    ...each("zip", (value) => ({
        ...others(),
        byArgument: (other) => listOf(outside("Pair", element(value), other?.args?.at(-1) ?? null)),
    })),
    ...each("reduce", (value) => ({ ...entry(value), takes: [entry(value), entry(value)] })),
    ...each("fold", (value) => ({
        ...nothing(),
        takes: [null, entry(value)],
        byArgument: (first) => guessed(first, true),
    })),
    ...table(
        [...NUMBERS, "ByteArray", "Char", "String"].map((name) => `to${name}`),
        (name) => () => outside(name.slice(2)),
    ),
    ...always("code compareTo hashCode length", () => outside("Int")),
    ...always("count indexOf lastIndex lastIndexOf size", ({ name }) =>
        Object.hasOwn(OUTSIDE_TYPES, name) ? outside("Int") : null,
    ),
    ...always("and or xor inv shl shr ushr", ({ name }) => (/^(?:Int|Long)$/.test(name) ? outside(name) : null)),
    ...always("inc dec coerceAtLeast coerceAtMost coerceIn", (one) => (isNumber(one) ? outside(one.name) : null)),
    ...always("plus minus times div rem", (one) =>
        isNumber(one) ? { isOutside: true, byArgument: calculated(one) } : one.name === "String" ? one : null,
    ),
    ...always("lowercase repeat replace substring trim trimEnd trimStart uppercase", (one) =>
        one.name === "String" ? one : null,
    ),
    ...always(
        "distinct distinctBy drop dropLast dropWhile filter filterNot filterNotNull reversed shuffled sorted sortedBy sortedByDescending sortedWith subList take takeLast takeWhile toList toMutableList",
        (one) =>
            one.name === "String"
                ? one
                : one.args?.length === 1
                  ? outside("List", ...one.args)
                  : one.args
                    ? same(one)
                    : null,
    ),
    get: itemOf,
};
const TYPES = new Set(["user_type", "nullable_type", "parenthesized_type", "function_type"]);
const FUNCTIONS = new Set(["function_declaration", "anonymous_function", "lambda_literal"]);
const ACCESSORS = new Set(["getter", "setter"]);

/**
 * Functions of the standard library that take a lambda. `it` or `this` in the lambda is the value they are called on.
 */
const WITH_IT = new Set(["also", "let", "onEach", "takeIf", "takeUnless", "use"]);
const WITH_THIS = new Set(["apply", "run", "with"]);
const WITHOUT_IT = new Set([
    ...WITH_THIS,
    "async",
    "buildList",
    "buildString",
    "coroutineScope",
    "launch",
    "lazy",
    "runBlocking",
    "runCatching",
    "supervisorScope",
    "synchronized",
    "withContext",
]);
const GIVES_RECEIVER = new Set(["also", "apply", "onEach", "takeIf", "takeUnless"]);
const GIVES_RESULT = new Set([
    "coroutineScope",
    "let",
    "run",
    "runBlocking",
    "supervisorScope",
    "synchronized",
    "use",
    "with",
    "withContext",
]);
const HOLDS_RESULT = {
    async: "Deferred",
    flatMap: "List",
    lazy: "Lazy",
    map: "List",
    mapIndexed: "List",
    mapNotNull: "List",
    runCatching: "Result",
    zip: "List",
};
const CHECKS = new Set(["check", "require"]);
const GIVES_ARGUMENT = new Set(["checkNotNull", "maxOf", "minOf", "requireNotNull"]);
/** Functions such as `listOf(user)` and `mutableStateOf(user)` return something that holds their arguments. */
const HOLDS_ARGUMENTS = /Of(?:NotNull)?$|^Mutable(?:State|Shared)Flow$/;

/** The functions that an operator can call. */
const OPERATORS = {
    "+": ["plus"],
    "-": ["minus"],
    "*": ["times"],
    "/": ["div"],
    "%": ["rem"],
    "+=": ["plusAssign", "plus"],
    "-=": ["minusAssign", "minus"],
};

const typeIn = (node) => named(node).find(({ type }) => TYPES.has(type));
const hasToken = (node, type) => node.children.some((one) => one.type === type);
const hasModifier = (node, text) => named(child(node, "modifiers")).some((one) => one.text === text);
const isForPlatforms = (node) =>
    Boolean(node) && (hasModifier(node, "expect") || hasModifier(node, "actual") || isForPlatforms(node.parent));
const last = (node) => named(node).at(-1);
const upper = (name) => name.charAt(0).toUpperCase() + name.slice(1);

/** The property that a getter or setter belongs to, which stands in front of it when it has its own line. */
function propertyOf(accessor) {
    if (accessor.parent.type === "property_declaration") return accessor.parent;
    let node = accessor.previousNamedSibling;
    while (node && ACCESSORS.has(node.type)) node = node.previousNamedSibling;
    return node;
}

/** The type that a function or property adds a member to: `fun User.badge()`. */
function extendedType(node) {
    const before = named(node).slice(
        0,
        named(node).findIndex(({ type }) => type === "simple_identifier" || type === "variable_declaration"),
    );
    return before.find(({ type }) => TYPES.has(type));
}

function nameOf(node) {
    switch (node.type) {
        case "function_declaration":
            return extendedType(node) ? null : child(node, "simple_identifier");
        case "class_declaration":
        case "companion_object":
        case "object_declaration":
        case "type_alias":
            return child(node, "type_identifier");
        default:
            return null;
    }
}

/** The type of the result, which comes after the parameters. */
function resultTypeOf(node) {
    const all = named(node);
    return all
        .slice(all.findIndex(({ type }) => type === "function_value_parameters") + 1)
        .find(({ type }) => TYPES.has(type));
}

const memberName = (node) => child(last(node), "simple_identifier");

// Calls. The grammar reads `run(a) { b }` as a call of `run(a)`.
const suffixOf = (call) => child(call, "call_suffix");
const lambdaOf = (call) => child(suffixOf(call), "annotated_lambda");
const isTrailing = (call) => {
    const [of] = named(call);
    return of?.type === "call_expression" && !lambdaOf(of) && !child(suffixOf(call), "value_arguments");
};
const innerCall = (call) => (isTrailing(call) ? call.namedChildren[0] : call);
const wholeCall = (call) =>
    call.parent.type === "call_expression" && innerCall(call.parent) === call ? call.parent : call;
const calleeOf = (call) => innerCall(call).namedChildren[0];
const calledName = (call) => {
    const of = calleeOf(call);
    return of.type === "navigation_expression" ? memberName(of)?.text : of.text;
};
const valueOf = (argument) =>
    argument.type === "value_argument" || argument.type === "annotated_lambda" ? last(argument) : argument;
const isNamed = (argument) => argument.type === "value_argument" && hasToken(argument, "=");

function argumentsOf(call) {
    if (call?.type === "infix_expression") return call.namedChildren.slice(2);
    if (/^(?:additive|multiplicative)_expression$|^assignment$/.test(call?.type)) return [last(call)];
    if (call?.type === "constructor_invocation") return named(child(call, "value_arguments"));
    if (!call) return [];
    const lambda = lambdaOf(wholeCall(call));
    return [...named(child(suffixOf(innerCall(call)), "value_arguments")), ...(lambda ? [lambda] : [])];
}

/**
 * What is called together with the arguments, for the choice between overloads. What a lambda gets depends on the other
 * arguments.
 */
function given(call, of, t, isForLambda = false) {
    const all = argumentsOf(call),
        values = all.map(valueOf),
        isConstant = (one) =>
            /^(?:integer|hex|bin)_literal$/.test((one?.type === "prefix_expression" ? last(one) : one)?.type);
    return t.given(
        of,
        values.map((one) =>
            isForLambda && one?.type === "lambda_literal" ? null : isConstant(one) ? t.literal("Int", true) : t.of(one),
        ),
        all.some(isNamed) ? all.map((one) => (isNamed(one) ? one.namedChildren[0].text : null)) : undefined,
    );
}

/** The value that a function of the standard library is called on. For `with` that is its first argument. */
function receiverOf(call, t) {
    const callee = calleeOf(call);
    return callee.type === "navigation_expression"
        ? t.of(callee.namedChildren[0])
        : calledName(call) === "with"
          ? t.of(valueOf(argumentsOf(call)[0]))
          : null;
}

/** The call that a function is passed to, and the place where. A lambda after the parentheses is the last argument. */
function passedTo(node) {
    const argument = node.parent;
    if (argument?.type === "annotated_lambda") return { call: argument.parent.parent, at: -1 };
    const list = argument?.parent;
    if (list?.type !== "value_arguments") return null;
    const call = list.parent.type === "call_suffix" ? list.parent.parent : list.parent;
    return { call, at: isNamed(argument) ? argument.namedChildren[0].text : list.namedChildren.indexOf(argument) };
}

const calledBy = (call, t) => t.of(call.type === "call_expression" ? calleeOf(call) : call.namedChildren[0]);

/** The type that a function has to fit where it is no argument, as in `val run: (User) -> Unit = { … }`. */
function expected(node, t) {
    const { parent } = node,
        before = node.previousNamedSibling;
    switch (parent.type) {
        case "property_declaration":
            return t.type(typeIn(child(parent, "variable_declaration")));
        case "assignment":
            return t.of(before);
        case "function_value_parameters":
            return t.type(typeIn(before));
        case "class_parameter":
            return t.type(typeIn(parent));
        case "function_body":
            return t.type(resultTypeOf(parent.parent));
        default:
            return null;
    }
}

/** What a function gets for a parameter without a type, or for `this`, from the place where it is written. */
function askedFor(node, position, t) {
    const place = passedTo(node);
    return place
        ? t.parameter(given(place.call, calledBy(place.call, t), t, true), place.at, position)
        : t.parameter(expected(node, t), position);
}

function declareLambda(node, declare) {
    const { call } = passedTo(node) ?? {},
        name = call?.type === "call_expression" ? calledName(call) : null,
        parameters = child(node, "lambda_parameters");
    const isStandard = WITH_THIS.has(name);
    const asked = (position) => (t) =>
        (position === 0 && WITH_IT.has(name)) || (position === "this" && isStandard)
            ? t.otherwise(askedFor(node, position, t), receiverOf(call, t))
            : askedFor(node, position, t);
    if (!WITH_IT.has(name) && passedTo(node))
        declare.receiver(asked("this"), { isCertain: isStandard && calleeOf(call).type === "navigation_expression" });
    named(parameters).forEach((one, i) =>
        one.type === "multi_variable_declaration"
            ? destructure(one, asked(i), declare)
            : declare.parameter(child(one, "simple_identifier"), typeIn(one) ? (t) => t.type(typeIn(one)) : asked(i)),
    );
    if (!parameters && !WITHOUT_IT.has(name))
        declare.parameter({ text: "it", startIndex: node.startIndex }, asked(0), { isOptional: true });
}

/** The variables in `val (id, name) = user`. */
function destructure(node, value, declare, options) {
    named(node).forEach((one, i) =>
        declare.variable(
            child(one, "simple_identifier"),
            (t) => (typeIn(one) ? t.type(typeIn(one)) : t.at(value(t), i)),
            { isTyped: true, ...options },
        ),
    );
}

function declareVariable(node, value, declare, options) {
    if (node.type === "multi_variable_declaration") destructure(node, value, declare, options);
    else
        declare.variable(child(node, "simple_identifier"), (t) => (typeIn(node) ? t.type(typeIn(node)) : value(t)), {
            isTyped: true,
            ...options,
        });
}

/** The value of a property: what comes after `=`, or what the object after `by` gives. */
function initialOf(node, t) {
    const delegate = child(node, "property_delegate"),
        value = named(node).at(-1);
    if (delegate) {
        const of = t.of(delegate.namedChildren[0]);
        return t.first([t.item(of), t.call(t.get(of, "getValue"), 2)]);
    }
    if (value.type === "getter") return t.result(value.opens);
    return hasToken(node, "=") ? t.of(value) : null;
}

/** The variables that have a more specific type when a condition is met, or when it is not: `shape is Circle && …`. */
function tested(condition, isMet) {
    const [first, second] = named(condition);
    switch (condition?.type) {
        case "check_expression":
            return first.type === "simple_identifier" && hasToken(condition, isMet ? "is" : "!is")
                ? [[first.text, second]]
                : [];
        case "conjunction_expression":
            return isMet ? [...tested(first, true), ...tested(second, true)] : [];
        case "disjunction_expression":
            return isMet ? [] : [...tested(first, false), ...tested(second, false)];
        case "parenthesized_expression":
            return tested(first, isMet);
        case "prefix_expression":
            return hasToken(condition, "!") ? tested(first, !isMet) : [];
        default:
            return [];
    }
}

function narrow(condition, isMet, declare, start) {
    for (const [name, type] of tested(condition, isMet))
        declare.narrow(name, (t) => t.type(type), { startIndex: start });
}

const isLeaving = (body) =>
    (last(body)?.type === "statements" ? last(last(body)) : last(body))?.type === "jump_expression";

/** The value of the function `node` when it is passed to a function of the standard library that calls it. */
const resultOfPassed = (node, t) => (node.opens ? t.result(node.opens) : t.call(t.of(node), 1));

/** What a call gives if its function is from the standard library. */
function standardResult(call, name, args, t) {
    const passed = args.length ? valueOf(args.at(-1)) : null,
        isFunction = passed && (FUNCTIONS.has(passed.type) || passed.type === "callable_reference");
    if (isFunction && GIVES_RECEIVER.has(name)) return receiverOf(call, t);
    if (isFunction && GIVES_RESULT.has(name)) return resultOfPassed(passed, t);
    if (isFunction && Object.hasOwn(HOLDS_RESULT, name))
        return t.with(t.literal(HOLDS_RESULT[name]), [
            name === "flatMap" ? t.item(resultOfPassed(passed, t)) : resultOfPassed(passed, t),
        ]);
    if (GIVES_ARGUMENT.has(name)) return args.length ? t.of(valueOf(args[0])) : null;
    if (!HOLDS_ARGUMENTS.test(name)) return null;
    const types = typeArguments(call, t),
        values = args.map((one) => t.of(valueOf(one))),
        of = t.literal(upper(name.replace(/Of(?:NotNull)?$/, "")));
    if (types.length) return t.with(of, types);
    return /^(?:mutable)?map/i.test(name)
        ? t.with(
              of,
              [0, 1].map((i) => t.any(values.map((pair) => t.at(pair, i)))),
          )
        : t.with(of, [t.any(values)]);
}

const projections = (list, t) =>
    named(list).map((one) => (one.namedChildren.length ? t.of(one.namedChildren.at(-1)) : t.literal()));
const typeArguments = (call, t) => projections(child(suffixOf(innerCall(call)), "type_arguments"), t);

/** The names in `shop.model.Tag`, each with the term of what it names. */
function pathOf(node, t) {
    const names = named(node).filter(({ type }) => type === "type_identifier"),
        terms = [];
    for (const name of names) terms.push(terms.length ? t.get(terms.at(-1), name.text) : t.of(name));
    return names.map((name, i) => [name, terms[i]]);
}

/** The parts of `user.boss.name` left of `=`, each with the term of the value up to there. */
function targets(node, t) {
    const parts = [];
    for (const one of named(node)) {
        const name = child(one, "simple_identifier"),
            of = parts.at(-1)?.[1];
        // A Java class has a method for this.
        const setter = name && one === named(node).at(-1) ? t.get(of, `set${upper(name.text)}`) : null;
        parts.push(
            one.type === "navigation_suffix"
                ? [name, t.first([setter, t.get(of, name.text)])]
                : one.type === "indexing_suffix"
                  ? [null, t.item(of)]
                  : [null, t.of(one)],
        );
    }
    return parts;
}

const operatorOf = (node) => node.children.find(({ type }) => Object.hasOwn(OPERATORS, type));
const operated = (node, t) => t.first(OPERATORS[operatorOf(node).type].map((name) => t.get(inner(node, t), name)));

/** `price + tax` stands for `price.plus(tax)`. */
function declareOperator(node, declare) {
    const token = operatorOf(node);
    if (token && !Object.hasOwn(LITERALS, node.namedChildren[0].type))
        declare.use(token, (t) => given(node, operated(node, t), t), { count: 1 });
}

/** The use of the function `name` that some syntax stands for, such as `get` for `users[0]`. */
const declareCall = (node, name, of, declare, count = 1) => declare.use(node, (t) => t.get(t.of(of), name), { count });

const branches = (node) =>
    named(node).filter(
        ({ type }) => type === "control_structure_body" || type === "statements" || type === "catch_block",
    );

export const kotlin = {
    scopes: {
        ...Object.fromEntries(
            ["class_declaration", "object_declaration", "companion_object", "object_literal", "type_alias"].map(
                (type) => [type, "class"],
            ),
        ),
        ...Object.fromEntries(
            [
                "function_declaration",
                "secondary_constructor",
                "anonymous_function",
                "lambda_literal",
                "getter",
                "setter",
            ].map((type) => [type, "function"]),
        ),
        ...Object.fromEntries(
            [
                "statements",
                "control_structure_body",
                "for_statement",
                "when_expression",
                "when_entry",
                "catch_block",
                "conjunction_expression",
                "disjunction_expression",
            ].map((type) => [type, "block"]),
        ),
        class_body: (node) => (node.parent.type === "enum_entry" ? "class" : null),
        property_declaration: (node) => (child(node, "type_parameters") ? "block" : null),
    },
    names: new Set(["simple_identifier", "type_identifier", "interpolated_identifier"]),
    typeNames: new Set(["type_identifier"]),
    access: { navigation_expression: [0, memberName], callable_reference: [0, -1] },
    sends: { infix_expression: [0, 1] },
    calls: { call_expression: 0 },
    skip: new Set(["package_header", "import_header", "navigation_suffix", "label"]),
    builtins: new Set(["this"]),
    definitionOf: (node) =>
        node.type === "getter"
            ? propertyOf(node)
            : node.type === "object_literal" && node.parent.type === "property_declaration"
              ? node.parent
              : node,
    nameOf,
    sourceOf: (node) => (ACCESSORS.has(node.type) ? propertyOf(node) : node),
    bodyOf: (node) => (node.type === "class_body" ? node : child(node, "class_body", "enum_class_body")),
    isInner: (node) => ["class_body", "object_literal"].includes(node.type) || hasModifier(node, "inner"),
    isType: (node) =>
        TYPES.has(node.type) &&
        ![
            "constructor_invocation",
            "delegation_specifier",
            "explicit_delegation",
            "check_expression",
            "type_test",
            "as_expression",
        ].includes(node.parent.type),
    resultOf: (node) =>
        node.type === "getter"
            ? (typeIn(node) ?? typeIn(child(propertyOf(node), "variable_declaration")))
            : resultTypeOf(node),
    returned(node) {
        if (node.type === "lambda_literal") return [last(child(node, "statements"))].filter(Boolean);
        const value = last(child(node, "function_body"));
        return value && value.type !== "statements" ? [value] : [];
    },
    argumentsOf,
    given,
    choosesByTypes: true,
    hasExactTypes: true,
    visibleSpaces: (namespace) => [namespace],
    /** In a library for several platforms, `expect` and each `actual` define the same thing. */
    hasParts: (node) => node.type !== "type_alias" && isForPlatforms(node),
    callMember: "invoke",
    readsNoFunctions: true,
    implicitSelf: true,
    hasNamedConstructors: true,
    hasNamedArguments: true,
    hasExtensions: true,
    /** The class that Java sees around the functions of a file. */
    facadeOf: (path) => `${upper(path.slice(path.lastIndexOf("/") + 1).replace(/\.kts?$/, ""))}Kt`,
    /** A property has methods in Java. */
    accessors: (name) => [`get${upper(name)}`, ...(/^is\p{Lu}/u.test(name) ? [] : [`is${upper(name)}`])],
    outsideTypes: OUTSIDE_TYPES,
    outsideMembers: OUTSIDE_MEMBERS,

    declare: {
        package_header: (node, declare) => declare.namespace(node.namedChildren[0].text),
        import_header(node, declare) {
            const path = node.namedChildren[0].text,
                alias = child(child(node, "import_alias"), "type_identifier");
            if (child(node, "wildcard_import")) declare.star((t) => t.global(path));
            else declare.imported(alias?.text ?? path.split(".").at(-1), (t) => t.global(path));
        },
        type_parameter(node, declare) {
            const name = child(node, "type_identifier"),
                later = named(child(node.parent.parent, "type_constraints")).filter(
                    (one) => child(one, "type_identifier").text === name.text,
                );
            declare.typeParameter(name, (t) => t.any([node, ...later].map((one) => t.of(typeIn(one)))));
        },
        delegation_specifier(node, declare) {
            const [one] = node.namedChildren,
                type = TYPES.has(one.type) ? one : one.namedChildren[0];
            declare.parent(
                type,
                (t) => t.of(type),
                one.type === "constructor_invocation" ? USE.EXTENDS : USE.IMPLEMENTS,
            );
        },
        class_declaration(node, declare) {
            const { scope } = declare,
                given =
                    (...result) =>
                    (t) =>
                        t.function(
                            [],
                            result.reduceRight((of, name) => t.with(t.literal(name), [of]), t.self(scope)),
                        );
            if (hasModifier(node, "data")) declare.field("copy", given());
            if (!child(node, "enum_class_body")) return;
            declare.field("valueOf", given());
            declare.field("values", given("Array"));
            declare.field("entries", (t) => t.with(t.literal("List"), [t.self(scope)]));
        },
        object_declaration(_node, declare) {
            const { scope } = declare;
            declare.field("INSTANCE", (t) => t.self(scope)); // Its name in Java.
        },
        companion_object: (_node, declare) => declare.companion(),
        enum_entry(node, declare) {
            const { scope } = declare,
                name = child(node, "simple_identifier");
            declare.label(name);
            declare.field(name.text, (t) => t.self(scope));
        },
        class_body: (node, declare) => {
            if (node.parent.type === "enum_entry") declare.parent(node, (t) => t.class(node.parent.scope), null);
        },
        class_parameter(node, declare) {
            const isRest = hasModifier(node, "vararg"),
                type = typeIn(node);
            declare.parameter(
                child(node, "simple_identifier"),
                (t) => (isRest ? t.with(t.literal("Array"), [t.of(type)]) : t.type(type)),
                { isOptional: hasToken(node, "="), isRest, isInitial: !child(node, "binding_pattern_kind") },
            );
        },
        parameter(node, declare) {
            const name = child(node, "simple_identifier"),
                type = typeIn(node);
            if (node.parent.type === "function_type_parameters") {
                declare.label(name);
                return;
            }
            const list = node.parent.children,
                at = list.indexOf(node),
                isRest = /\bvararg\b/.test(list[at - 1]?.text);
            declare.parameter(name, (t) => (isRest ? t.with(t.literal("Array"), [t.of(type)]) : t.type(type)), {
                isOptional: list[at + 1]?.type === "=",
                isRest,
            });
        },
        function_declaration(node, declare) {
            const type = extendedType(node);
            if (!type) return;
            declare.label(child(node, "simple_identifier"));
            declare.extend((t) => t.of(type), { isPrivate: hasModifier(node, "private") });
        },
        getter(node, declare) {
            const property = propertyOf(node),
                type = extendedType(property);
            declare.variable({ text: "field", startIndex: node.startIndex }, (t) => initialOf(property, t), {
                isTyped: true,
            });
            if (type) declare.extend((t) => t.of(type), { isPrivate: hasModifier(property, "private") });
        },
        setter(node, declare) {
            const property = propertyOf(node),
                type = typeIn(child(property, "variable_declaration")),
                value = (t) => (type ? t.type(type) : initialOf(property, t));
            declare.variable({ text: "field", startIndex: node.startIndex }, value, { isTyped: true });
            declare.parameter(child(child(node, "parameter_with_optional_type"), "simple_identifier"), value);
        },
        property_declaration(node, declare) {
            const variable = child(node, "variable_declaration", "multi_variable_declaration");
            if (extendedType(node)) declare.label(child(variable, "simple_identifier"));
            else
                declareVariable(variable, (t) => initialOf(node, t), declare, {
                    after: node.parent.type === "statements" ? node : null,
                });
        },
        additive_expression: declareOperator,
        multiplicative_expression: declareOperator,
        assignment: declareOperator,
        indexing_expression: (node, declare) =>
            declareCall(
                node.namedChildren[1],
                "get",
                node.namedChildren[0],
                declare,
                named(node.namedChildren[1]).length,
            ),
        check_expression: (node, declare) => {
            if (hasToken(node, "in") || hasToken(node, "!in"))
                declareCall(node, "contains", node.namedChildren[1], declare);
        },
        range_test: (node, declare) => declareCall(node, "contains", node.namedChildren[0], declare),
        lambda_literal: declareLambda,
        for_statement(node, declare) {
            const [variable, of] = named(node);
            declareVariable(variable, (t) => t.item(t.of(of), "pair"), declare, { after: of });
        },
        when_subject(node, declare) {
            const variable = child(node, "variable_declaration");
            if (variable) declareVariable(variable, (t) => t.of(last(node)), declare, { after: node });
        },
        when_entry(node, declare) {
            const conditions = named(node)
                    .filter(({ type }) => type === "when_condition")
                    .map((one) => one.namedChildren[0]),
                subject = child(node.parent, "when_subject");
            const name = child(child(subject, "variable_declaration") ?? subject, "simple_identifier")?.text,
                types = conditions.filter((one) => one.type === "type_test" && hasToken(one, "is")).map(typeIn);
            if (!subject && conditions.length === 1) narrow(conditions[0], true, declare);
            else if (name && types.length && types.length === conditions.length)
                declare.narrow(name, (t) => t.any(types.map((type) => t.type(type))));
        },
        control_structure_body(node, declare) {
            if (["if_expression", "while_statement"].includes(node.parent.type))
                narrow(node.parent.namedChildren[0], node === child(node.parent, "control_structure_body"), declare);
        },
        if_expression(node, declare) {
            const [condition, body, other] = named(node);
            if (!other && isLeaving(body)) narrow(condition, false, declare, node.endIndex);
        },
        // What comes after `require(…)`, `check(…)` or `x as User` is only reached when that is true.
        call_expression(node, declare) {
            const [first] = node.parent.type === "statements" && CHECKS.has(calledName(node)) ? argumentsOf(node) : [];
            if (first) narrow(valueOf(first), true, declare, node.endIndex);
        },
        as_expression(node, declare) {
            const [value, type] = node.namedChildren;
            if (node.parent.type === "statements" && value.type === "simple_identifier" && !hasToken(node, "as?"))
                declare.narrow(value.text, (t) => t.type(type), { startIndex: node.endIndex });
        },
        conjunction_expression: (node, declare) => narrow(node.namedChildren[0], true, declare, last(node).startIndex),
        disjunction_expression: (node, declare) => narrow(node.namedChildren[0], false, declare, last(node).startIndex),
        catch_block: (node, declare) =>
            declare.variable(child(node, "simple_identifier"), (t) => t.type(typeIn(node)), { isTyped: true }),
        value_argument: (node, declare) => {
            if (isNamed(node)) declare.label(node.namedChildren[0]);
        },
        user_type(node, declare) {
            const isType = kotlin.isType(node);
            named(node)
                .filter(({ type }) => type === "type_identifier")
                .slice(1)
                .forEach((name, i) => {
                    declare.label(name);
                    declare.use(name, (t) => pathOf(node, t)[i + 1][1], { isType });
                });
        },
        directly_assignable_expression(node, declare) {
            named(node).forEach((one, i) => {
                if (one.type === "navigation_suffix")
                    declare.use(child(one, "simple_identifier"), (t) => targets(node, t)[i][1]);
                else if (one.type === "indexing_suffix")
                    declare.use(one, (t) => t.get(targets(node, t)[i - 1][1], one === last(node) ? "set" : "get"), {
                        count: named(one).length + (one === last(node) ? 1 : 0),
                    });
            });
        },
        this_expression: (node, declare) => named(node).forEach((label) => declare.label(label)),
        super_expression: (node, declare) => {
            if (hasToken(node, "@")) declare.label(child(node, "type_identifier"));
        },
        type_alias: (node, declare) => declare.alias((t) => t.of(typeIn(node))),
    },

    terms: {
        ...Object.fromEntries(Object.entries(LITERALS).map(([type, name]) => [type, (_node, t) => t.literal(name)])),
        ...Object.fromEntries(
            ["parenthesized_expression", "postfix_expression", "when_subject"].map((type) => [type, inner]),
        ),
        ...Object.fromEntries(
            [
                "nullable_type",
                "parenthesized_type",
                "prefix_expression",
                "annotated_lambda",
                "catch_block",
                "control_structure_body",
                "statements",
            ].map((type) => [type, (node, t) => t.of(last(node))]),
        ),
        ...Object.fromEntries(
            ["lambda_literal", "anonymous_function"].map((type) => [type, (node, t) => t.signature(node.opens)]),
        ),
        ...Object.fromEntries(
            ["if_expression", "try_expression"].map((type) => [
                type,
                (node, t) => t.any(branches(node).map((one) => t.of(one))),
            ]),
        ),
        ...Object.fromEntries(
            ["additive_expression", "multiplicative_expression"].map((type) => [
                type,
                (node, t) => t.call(given(node, operated(node, t), t), 1),
            ]),
        ),
        /** `::save` can mean any function, unlike a bare name. */
        simple_identifier: (node, t) =>
            node.parent.type === "callable_reference"
                ? t.named(node.text, node.scope, node.startIndex, false, true)
                : t.meant(node),
        spread_expression: (node, t) => t.item(inner(node, t)),
        when_expression: (node, t) =>
            t.any(
                named(node)
                    .filter(({ type }) => type === "when_entry")
                    .map((entry) => t.of(last(entry))),
            ),
        user_type: (node, t) => t.with(pathOf(node, t).at(-1)[1], projections(child(node, "type_arguments"), t)),
        function_type(node, t) {
            const receiver = child(node, "type_identifier"),
                parameters = named(child(node, "function_type_parameters")).map((one) =>
                    TYPES.has(one.type) ? one : typeIn(one),
                );
            return t.function(
                parameters.map((type) => t.of(type)),
                t.type(last(node)),
                receiver && { self: t.with(t.of(receiver), projections(child(node, "type_arguments"), t)) },
            );
        },
        navigation_expression(node, t) {
            const name = memberName(node);
            return name ? t.get(inner(node, t), name.text) : t.literal("KClass");
        },
        callable_reference(node, t) {
            if (hasToken(node, "class")) return t.literal("KClass");
            return node.namedChildren.length > 1 ? t.get(inner(node, t), node.namedChildren[1].text) : inner(node, t);
        },
        call_expression(node, t) {
            const args = argumentsOf(node),
                name = calledName(node);
            const result = t.call(given(node, t.with(t.of(calleeOf(node)), typeArguments(node, t)), t), args.length);
            const standard = standardResult(node, name, args, t);
            return standard == null ? result : t.otherwise(result, standard);
        },
        infix_expression(node, t) {
            const [left, name, right] = named(node);
            return name.text === "to"
                ? t.with(t.literal("Pair"), [t.of(left), t.of(right)])
                : t.call(given(node, t.called(node), t), 1);
        },
        indexing_expression: (node, t) => t.otherwise(t.call(t.get(inner(node, t), "get"), 1), t.item(inner(node, t))),
        directly_assignable_expression: (node, t) => targets(node, t).at(-1)[1],
        elvis_expression: (node, t) => t.first(named(node).map((one) => t.of(one))),
        as_expression: (node, t) => t.type(node.namedChildren[1]),
        this_expression(node, t) {
            const label = child(node, "type_identifier")?.text;
            const isMeant = ({ node: of, self, kind }) =>
                of && (kind === "class" || self) && (nameOf(of) ?? child(of, "simple_identifier"))?.text === label;
            return t.self(label ? node.scope.closest(isMeant) : node.scope);
        },
        super_expression: (node, t) => t.super(node.scope),
        object_literal: (node, t) => t.self(node.opens),
    },
};
