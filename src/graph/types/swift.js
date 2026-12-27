/** How Swift names, types and calls things. */
import { USE } from "./collect.js";
import { TRAILING } from "./overloads.js";
import { child, field, inner, named } from "./nodes.js";
import { always, COMMON_MEMBERS, each, element, others, outside, same } from "./outside.js";
import { isTestPath } from "../../util/paths.js";

const LITERALS = {
    line_string_literal: "String",
    multi_line_string_literal: "String",
    integer_literal: "Int",
    real_literal: "Double",
    boolean_literal: "Bool",
    equality_expression: "Bool",
    comparison_expression: "Bool",
    conjunction_expression: "Bool",
    disjunction_expression: "Bool",
    check_expression: "Bool",
};
const LISTS = [
    "Collection",
    "Sequence",
    "BidirectionalCollection",
    "MutableCollection",
    "RandomAccessCollection",
    "RangeReplaceableCollection",
];
const TEXTS = [...LISTS, "StringProtocol"];
const NUMBERS = ["Numeric", "SignedNumeric", "Comparable", "Strideable"];
const FRACTIONS = [...NUMBERS, "FloatingPoint", "BinaryFloatingPoint"];
const OUTSIDE_TYPES = {
    Bool: [],
    Sequence: [],
    Collection: ["Sequence"],
    Array: LISTS,
    Set: LISTS,
    Dictionary: LISTS,
    String: TEXTS,
    Substring: TEXTS,
    Int: [...NUMBERS, "BinaryInteger", "FixedWidthInteger", "SignedInteger"],
    Double: FRACTIONS,
    CGFloat: ["Double", ...FRACTIONS],
    Error: [],
    // A type with one of these parents can be written as a literal.
    ExpressibleByStringLiteral: ["String"],
    ExpressibleByStringInterpolation: ["String"],
    ExpressibleByIntegerLiteral: ["Int"],
    ExpressibleByFloatLiteral: ["Double", "Int"],
    ExpressibleByBooleanLiteral: ["Bool"],
    ExpressibleByArrayLiteral: ["Array"],
    OptionSet: ["Array"],
    ExpressibleByDictionaryLiteral: ["Dictionary"],
};
/** The names that an extension has for the type arguments of these types. */
const OUTSIDE_PARAMETERS = new Map([
    ...["Array", "Set", "Collection", "Sequence"].map((name) => [name, ["Element"]]),
    ["Dictionary", ["Key", "Value"]],
    ["Result", ["Success", "Failure"]],
]);
const elementOf = ({ args }) => (args?.length === 1 ? args[0] : null);
/** What common members of lists, maps and strings give. */
const OUTSIDE_MEMBERS = {
    ...COMMON_MEMBERS,
    ...always("count hashValue", () => outside("Int")),
    ...always("isEmpty contains allSatisfy", () => outside("Bool")),
    ...always("description debugDescription joined uppercased lowercased", () => outside("String")),
    ...always("filter sorted reversed shuffled prefix suffix dropFirst dropLast", (list) => list),
    ...always("first last min max randomElement popLast removeFirst removeLast", elementOf),
    ...always("current default main shared standard", ({ name }) => (name ? outside(name) : null)),
    enumerated: (list) => elementOf(list) && outside("Array", { tuple: [null, elementOf(list)] }),
    values: ({ args }) => (args?.length === 2 ? outside("Array", args[1]) : null),
    ...each("compactMap", others),
    ...each("fromOpaque passRetained passUnretained", same),
    ...each("takeRetainedValue takeUnretainedValue", element),
    ...each("compactMapValues failure mapValues", ({ args }) => ({ isOutside: true, takes: args.slice(-1) })),
    get: ({ args }) => args?.[0], // Of a `Result`.
    keys: ({ args }) => (args?.length === 2 ? outside("Array", args[0]) : null),
};
/** Functions of the standard library that give a list of what their closure returns. */
const MAPS = new Set(["map", "compactMap", "flatMap"]);

/** Types that need no import, and that nothing in a class hides. */
const STANDARD = ["Any", "Bool", "Character", "Double", "Float", "Int", "Int64", "Never", "String", "UInt", "Void"];

const before = (node) => node.parent.namedChildren[node.parent.namedChildren.indexOf(node) - 1];
const typeOf = (node) => named(node).findLast(({ type }) => type.endsWith("_type"));
const isExtension = (node) =>
    node.type === "class_declaration" && node.children.some(({ type }) => type === "extension");
const isBody = (node) => node.type.endsWith("class_body") || node.type === "protocol_body";
const fieldOf = (name) => (node, t) => t.of(field(node, name));
/** `price * 2` is a price. */
const operand = (node, t) => t.of(field(node, LITERALS[field(node, "rhs").type] ? "lhs" : "rhs"));

function isStatic(node) {
    while (node.parent && !isBody(node.parent)) node = node.parent;
    return node.children[0].type === "class"
        ? node.type !== "class_declaration"
        : /\b(?:static|class)\b/.test(child(node, "modifiers")?.text);
}

/** `make(1) { … }` is one call, but the tree has a call of `make(1)` in it. This is the outer one. */
const isContinued = (call) =>
    call.namedChildren[0].type === "call_expression" && !child(call.namedChildren[1], "value_arguments");
const suffixOf = (call) => child(call, "call_suffix", "constructor_suffix");
const isSubscript = (call) => child(suffixOf(call), "value_arguments")?.children[0].type === "[";
/** `show(_:)` names a function. */
const isReference = (call) =>
    named(child(suffixOf(call), "value_arguments")).some((argument) => field(argument, "reference_specifier"));
/** The grammar takes `each { … }` for something else than a call. */
const isEach = (node) => node?.type === "value_parameter_pack" && node.namedChildren[0]?.type === "lambda_literal";
const calleeOf = (call) => (isSubscript(call) || isContinued(call) || isReference(call) ? null : call.namedChildren[0]);

function argumentsOf(call) {
    if (isEach(call)) return call.namedChildren;
    const own = named(suffixOf(call)).flatMap((part) =>
        part.type === "value_arguments"
            ? part.namedChildren.filter(({ type }) => type === "value_argument")
            : part.type === "lambda_literal"
              ? [part]
              : [],
    );
    return call.parent.type === "call_expression" && isContinued(call.parent)
        ? [...own, ...argumentsOf(call.parent)]
        : own;
}
/** The start of a chain: `.free` in `.free.renamed("a")`. */
function rootOf(node) {
    while (/^(?:navigation|call)_expression$/.test(node?.type)) node = node.namedChildren[0];
    return node;
}
const valueOf = (argument) => (argument.type === "lambda_literal" ? argument : field(argument, "value"));

function labelOf(argument) {
    if (argument.type === "value_argument") return child(argument, "value_argument_label")?.text ?? "_";
    const label = before(argument);
    return label?.type === "simple_identifier" ? label.text : TRAILING;
}

const wholeCall = (call) => (isContinued(call) ? call.namedChildren[0] : call);
const calleeTerm = (call, t) =>
    isEach(call) ? t.named("each", call.scope, call.startIndex) : t.of(call.namedChildren[0]);
/** What is passed. `\.name` can be a function, and `.free` can be of any type that has it. */
function passed(node, t) {
    const root = rootOf(node),
        isKeyPath = root?.type === "key_path_expression";
    return root?.type === "prefix_expression" && isShorthand(root)
        ? t.shorthand(field(root, "target").text)
        : isKeyPath
          ? t.function([], t.of(node))
          : t.of(node);
}
const given = (call, callee, t) =>
    t.given(
        callee,
        argumentsOf(call).map((argument) => passed(valueOf(argument), t)),
        argumentsOf(call).map(labelOf),
    );

/** What a call means without the arguments whose type depends on that. */
function calledFor(call, t) {
    const all = argumentsOf(call),
        isOpen = (argument) => /^(?:lambda_literal|key_path_expression)$/.test(rootOf(valueOf(argument))?.type);
    return t.given(
        calleeTerm(call, t),
        all.map((argument) => (isOpen(argument) ? t.function([], null) : passed(valueOf(argument), t))),
        all.map(labelOf),
    );
}

/** `items.reduce(Total()) { … }` gives what it starts with, also to its closure. */
const isReduce = (call) =>
    call.namedChildren[0].type === "navigation_expression" &&
    nameOfSuffix(call.namedChildren[0]) === "reduce" &&
    argumentsOf(call).length === 2;

/** The type that an argument has to fit. */
function expectedArgument(argument, t, inner) {
    const suffix = argument.type === "value_argument" ? argument.parent.parent : argument.parent;
    if (!isEach(suffix) && (!suffix?.type.endsWith("_suffix") || isSubscript(suffix.parent))) return null;
    const call = isEach(suffix) ? suffix : wholeCall(suffix.parent);
    const all = argumentsOf(call),
        parameter = t.parameter(calledFor(call, t), all.indexOf(argument), inner);
    if (inner !== 0 || all[0] === argument) return parameter;
    const first = t.of(valueOf(all[0]));
    // A function from outside gives its closure what it gets, or the elements of that: `ForEach(items) { item in … }`.
    return t.first(isReduce(call) ? [first, parameter] : [parameter, t.item(first), first]);
}

/** The type that an expression has to fit, for a member without its type as in `.free`, and for a closure. */
function expected(node, t) {
    const { parent } = node;
    switch (parent.type) {
        case "value_argument":
            return expectedArgument(parent, t);
        case "call_suffix":
            return expectedArgument(node, t);
        case "property_declaration":
            return t.type(
                typeOf(
                    parent.namedChildren.findLast(
                        (one) => one.type === "type_annotation" && one.startIndex < node.startIndex,
                    ),
                ),
            );
        case "assignment":
            return t.of(field(parent, "target"));
        case "equality_expression":
            return t.of(parent.namedChildren.find((one) => one !== node));
        case "nil_coalescing_expression":
            return t.first([expected(parent, t), node.fieldName === "if_nil" ? t.of(field(parent, "value")) : null]);
        case "array_literal":
        case "dictionary_literal":
            return t.item(expected(parent, t));
        case "control_transfer_statement":
            return expectedResult(node, t);
        case "statements":
            return parent.namedChildren.length > 1
                ? null
                : /^(?:if_statement|switch_entry)$/.test(parent.parent.type)
                  ? expected(parent.parent, t)
                  : expectedResult(node, t);
        case "function_declaration":
        case "init_declaration":
            return t.type(
                typeOf(
                    parent.namedChildren.findLast(
                        (one) => one.type === "parameter" && one.startIndex < node.startIndex,
                    ),
                ),
            );
        case "navigation_expression":
        case "call_expression":
        case "ternary_expression":
        case "try_expression":
        case "await_expression":
        case "tuple_expression":
        case "switch_statement":
            return expected(parent, t);
        default:
            return null;
    }
}

function expectedResult(node, t) {
    const scope = node.scope.closest(({ kind }) => kind === "function");
    if (!scope) return null;
    return scope.node.type === "lambda_literal" && !resultOf(scope.node)
        ? t.call(expected(scope.node, t))
        : t.type(resultOf(scope.node));
}

function closureParameter(closure, position, t) {
    if (!closure) return null;
    const { parent } = closure;
    if (parent.type === "value_argument") return expectedArgument(parent, t, position);
    return parent.type === "call_suffix" || isEach(parent)
        ? expectedArgument(closure, t, position)
        : t.parameter(expected(closure, t), position);
}

/** `\.name` is a function of what the call gives to its closure. */
function keyPath(node, t) {
    if (node.namedChildren.length) return t.instance(inner(node, t));
    while (node.parent.type === "navigation_expression") node = node.parent;
    return closureParameter(node, 0, t);
}

function resultOf(node) {
    if (node.type === "computed_property")
        return typeOf(
            node.parent.type === "property_declaration" ? child(node.parent, "type_annotation") : node.parent,
        );
    if (node.type === "lambda_literal") return typeOf(field(node, "type"));
    return node.type === "init_declaration" ? null : typeOf(node);
}

/** The value of a closure with a single expression, and those after `return`. */
function returned(node) {
    const statements = named(child(node, "statements")),
        last = statements.at(-1);
    if (node.type !== "lambda_literal" || !last) return [];
    return [
        last.type === "control_transfer_statement" ? field(last, "result") : statements.length === 1 ? last : null,
    ].filter(Boolean);
}

/**
 * The variables of a pattern, given as its parts. In `(a, b)` of a loop or after `let`, bare names are variables too.
 */
function bind(parts, value, declare, isBinding = parts.some(({ type }) => type === "value_binding_pattern")) {
    const patterns = parts.filter(({ type }) => type === "pattern"),
        dot = parts.findIndex(({ type }) => type === "."),
        name = parts[dot + 1];
    const nested = (pattern, of) => bind(pattern.children, of, declare, isBinding || undefined);
    if (dot >= 0) {
        const isValue = name.text === "some",
            member = (t) => t.get(t.classOf(value(t)), name.text);
        declare.label(name);
        if (!isValue) declare.use(name, member);
        parts.forEach((part, i) => {
            if (part.type === "simple_identifier" && parts[i + 1]?.type === ":") declare.label(part);
        });
        patterns.forEach((pattern, i) => nested(pattern, isValue ? value : (t) => t.parameter(member(t), i)));
        return;
    }
    const type = parts.find((part) => part.type.endsWith("_type")),
        own = parts.find((part) => part.type === "simple_identifier");
    const of = type ? (t) => t.type(type) : value;
    if (own && (isBinding || own.fieldName === "bound_identifier")) declare.variable(own, of, { isTyped: true });
    patterns.forEach((pattern, i) => nested(pattern, patterns.length > 1 ? (t) => t.at(of(t), i) : of));
}

/** `if let user, let home = user.home, case .open(let door) = home.state`. */
function conditions(node, declare) {
    const clauses = [[]],
        end =
            node.type === "guard_statement" ? undefined : node.children.find(({ type }) => type === "else")?.startIndex;
    for (const part of node.children.slice(1)) {
        if (part.type === "statements" || part.type === "{" || part.type === "else") break;
        if (part.type === ",") clauses.push([]);
        else clauses.at(-1).push(part);
    }
    for (const clause of clauses) {
        const equals = clause.findIndex(({ type }) => type === "="),
            left = equals < 0 ? clause : clause.slice(0, equals),
            value = clause[equals + 1];
        if (left[0]?.type === "case") bind(left.slice(1), (t) => t.of(value), declare);
        else if (left[0]?.type === "value_binding_pattern" && left[1].text !== "self") {
            const name = left[1],
                type = left.find((part) => part.type === "type_annotation"),
                scope = declare.scope;
            const same = (t) => t.named(name.text, scope, name.startIndex - 1);
            declare.variable(name, (t) => (type ? t.type(typeOf(type)) : equals < 0 ? same(t) : t.of(value)), {
                isTyped: true,
                after: equals < 0 ? null : value,
                end,
            });
        }
    }
}

/** The variables of `let a: Int, (b, c) = pair`. */
function variables(node, declare) {
    const { namedChildren } = node,
        starts = namedChildren.filter(({ type }) => type === "pattern");
    starts.forEach((pattern, i) => {
        const parts = namedChildren.filter(
            (part) => part.startIndex > pattern.startIndex && !(part.startIndex >= starts[i + 1]?.startIndex),
        );
        const type = parts.find((part) => part.type === "type_annotation"),
            value = parts.find((part) => part.fieldName === "value");
        const of = (t) => (type ? t.type(typeOf(type)) : t.instance(t.of(value))),
            name = field(pattern, "bound_identifier");
        if (name) declare.variable(name, of, { isTyped: true, after: value });
        else bind(pattern.children, of, declare, true);
    });
}

/** The stored properties of a struct without an `init` are the parameters of the one that it gets. */
function memberwise(body, t) {
    const stored = body.namedChildren.filter(
        (node) => node.type === "property_declaration" && !child(node, "computed_property") && !isStatic(node),
    );
    const names = stored.map((node) => field(child(node, "pattern"), "bound_identifier")).filter(Boolean);
    return t.function(
        names.map((name) => t.type(name)),
        null,
        { labels: names.map((name) => name.text) },
    );
}

/** The conditions after `where`. */
const constrained = (node) =>
    named(child(node, "type_constraints"))
        .flatMap((one) => one.namedChildren)
        .filter((one) => field(one, "constrained_type"));
const bounds = (node, name, t) =>
    constrained(node)
        .filter((one) => field(one, "constrained_type").text === name)
        .map((one) => t.of(typeOf(one)));

/**
 * The type arguments that an extension has names for: all those of a type from outside, or the ones in its conditions.
 */
const parametersOf = (node) =>
    OUTSIDE_PARAMETERS.get(field(node, "name").text) ?? [
        ...new Set(constrained(node).map((one) => field(one, "constrained_type").text)),
    ];

/** `[T]` for an extension with `where Element == T`. */
function extended(node, t) {
    const types = parametersOf(node).map((name) => t.any(bounds(node, name, t))),
        of = t.of(field(node, "name"));
    return types.some((term) => term != null) ? t.with(of, types) : of;
}

/** `$path` gives a binding for the property `path`. */
const isProjected = (name) => /^\$\D/.test(name);
const nameOf = (node, t) =>
    STANDARD.includes(node.text)
        ? t.literal(node.text)
        : t.named(node.text.replaceAll("`", ""), node.scope, node.startIndex);
const isSelfType = (node) => node.text === "Self" && node.parent.type === "user_type";
/** `.free`, whose type follows from the place where it is. */
const isShorthand = (node) => node.children[0].type === ".";
const nameOfSuffix = (node) => field(field(node, "suffix"), "suffix")?.text;

export const swift = {
    scopes: {
        class_declaration: "class",
        protocol_declaration: "class",
        typealias_declaration: "class",
        function_declaration: "function",
        protocol_function_declaration: "function",
        init_declaration: "function",
        deinit_declaration: "function",
        subscript_declaration: "function",
        computed_property: "function",
        lambda_literal: "function",
        statements: "block",
        if_statement: "block",
        while_statement: "block",
        for_statement: "block",
        switch_entry: "block",
        catch_block: "block",
        computed_setter: "block",
        willset_clause: "block",
        didset_clause: "block",
    },
    names: new Set(["simple_identifier", "type_identifier"]),
    access: {
        navigation_suffix: [(node) => field(node.parent, "target"), "suffix"],
        prefix_expression: [
            (node) => (isShorthand(node) ? null : node),
            (node) => (isShorthand(node) ? field(node, "target") : node),
        ],
    },
    calls: {
        call_expression: calleeOf,
        macro_invocation: calleeOf,
        value_parameter_pack: (node) => (isEach(node) ? node.children[0] : null),
        constructor_expression: "constructed_type",
    },
    carriers: {
        navigation_expression: (node) => field(node, nameOfSuffix(node) === "init" ? "target" : "suffix"),
        user_type: (node) => node.namedChildren.findLast(({ type }) => type === "type_identifier"),
        // The grammar reads `a + f()` as a call of `a + f`, and `a + b.c` as a member of `a + b`.
        additive_expression: "rhs",
        multiplicative_expression: "rhs",
        prefix_expression: (node) => (isShorthand(node) ? null : field(node, "target")),
    },
    skip: new Set([
        "import_declaration",
        "identifier",
        "operator_declaration",
        "precedence_group_declaration",
        "directive",
        "value_argument_label",
    ]),
    builtins: new Set([...STANDARD, "self", "Self", "defer", "_", ...Array.from({ length: 10 }, (_, i) => `$${i}`)]),
    nameOf: (node) => (isExtension(node) || node.type === "init_declaration" ? null : field(node, "name")),
    isType: (node) => node.type.endsWith("_type") && !/^(?:constructor|as|check)_expression$/.test(node.parent.type),
    resultOf,
    returned,
    argumentsOf,
    given,
    isStatic,
    isVisible: (from, to) => isTestPath(from) || !isTestPath(to),
    visibleSpaces: (module) => [module],
    spacesOf: modulesOf,
    implicitSelf: true,
    hidesByKind: true,
    hasNamedConstructors: true,
    extension: "module",
    indexer: "subscript",
    choosesByTypes: true,
    hasExactTypes: true,
    outsideTypes: OUTSIDE_TYPES,
    outsideMembers: OUTSIDE_MEMBERS,

    declare: {
        import_declaration(node, declare) {
            const module = child(node, "identifier").namedChildren[0].text;
            declare.star((t) => t.global(module));
        },
        class_declaration(node, declare) {
            const is = (keyword) => node.children.some(({ type }) => type === keyword);
            if (isExtension(node)) {
                for (const name of field(node, "name").namedChildren)
                    if (name.type === "type_identifier") declare.reopen(name);
                for (const name of parametersOf(node))
                    declare.typeParameter({ text: name, startIndex: 0 }, (t) =>
                        t.any([...bounds(node, name, t), name === "Failure" ? t.literal("Error") : null]),
                    );
                declare.alias((t) => extended(node, t));
            }
            if (is("struct")) declare.initializer((t) => memberwise(field(node, "body"), t));
            node.namedChildren
                .filter(({ type }) => type === "inheritance_specifier")
                .forEach((one, i) => {
                    const type = field(one, "inherits_from");
                    if (type.text === "CaseIterable")
                        declare.field("allCases", (t) => t.with(t.literal("Array"), [t.class(type.scope)]));
                    declare.parent(type, (t) => t.of(type), is("class") && i === 0 ? USE.EXTENDS : USE.IMPLEMENTS);
                });
        },
        protocol_declaration: (node, declare) => swift.declare.class_declaration(node, declare),
        typealias_declaration(node, declare) {
            declare.scope.bodyStart = node.endIndex; // Its type is no name inside it.
            declare.alias((t) => t.of(typeOf(node)));
        },
        associatedtype_declaration: (node, declare) =>
            declare.variable(field(node, "name"), (t) => t.param(field(node, "name").text, t.of(typeOf(node))), {
                isTypeParameter: true,
            }),
        type_parameter(node, declare) {
            const [name] = node.namedChildren,
                owner = node.parent.parent;
            declare.typeParameter(name, (t) => t.any([t.of(typeOf(node)), ...bounds(owner, name.text, t)]));
        },
        enum_entry(node, declare) {
            const { scope } = declare,
                self = (t) => t.instance(t.class(scope));
            node.namedChildren.forEach((name, i) => {
                if (name.fieldName !== "name") return;
                const payload =
                        node.namedChildren[i + 1]?.type === "enum_type_parameters" ? node.namedChildren[i + 1] : null,
                    types = named(payload).filter(({ type }) => type.endsWith("_type"));
                const labels = types.map((type) =>
                    before(type)?.type === "simple_identifier" ? before(type).text : "_",
                );
                declare.label(name);
                for (const label of named(payload)) if (label.type === "simple_identifier") declare.label(label);
                declare.field(name.text, (t) =>
                    payload
                        ? t.function(
                              types.map((type) => t.type(type)),
                              self(t),
                              { labels },
                          )
                        : self(t),
                );
            });
        },
        subscript_declaration(node, declare) {
            const { scope } = declare,
                [label] = named(child(node, "parameter"));
            declare.field("subscript", (t) => t.signature(scope));
            // With `subscript(dynamicMember: KeyPath<Item, …>)`, the type also has the members of an `Item`.
            const path =
                label?.text === "dynamicMember"
                    ? child(child(node, "parameter").namedChildren.at(-1), "type_arguments")
                    : null;
            if (path) declare.parent(node, (t) => t.of(path.namedChildren[0]), null);
        },
        property_declaration: variables,
        protocol_property_declaration: (node, declare) =>
            declare.variable(
                field(field(node, "name"), "bound_identifier"),
                (t) => t.type(typeOf(child(node, "type_annotation"))),
                { isTyped: true },
            ),
        parameter(node, declare) {
            const { children } = node.parent,
                after = children[children.indexOf(node) + 1]?.type,
                name = node.namedChildren.findLast(({ type }) => type === "simple_identifier");
            const label = node.parent.type === "subscript_declaration" ? "_" : node.namedChildren[0].text,
                isRest = after === "..." || node.children.at(-1).type === "...";
            declare.label(node.namedChildren[0]);
            const type = typeOf(node),
                isAuto = /@autoclosure\b/.test(node.text); // A call gives what this function returns.
            if (isAuto) declare.variable(name, (t) => t.type(type), { isTyped: true });
            declare.parameter(
                isAuto ? null : name,
                (t) => (isRest ? t.with(t.literal("Array"), [t.of(type)]) : t.type(isAuto ? typeOf(type) : type)),
                { isRest, isOptional: after === "=", label: isRest ? `${label}...` : label },
            );
        },
        lambda_parameter(node, declare) {
            const closure = declare.scope.node,
                position = node.parent.namedChildren.indexOf(node),
                type = typeOf(node);
            const name = field(node, "name"),
                value = (t) => (type ? t.type(type) : closureParameter(closure, position, t));
            declare.parameter(name, value);
            if (isProjected(name.text)) declare.imported(name.text.slice(1), value);
        },
        capture_list_item: (node, declare) => {
            if (field(node, "value"))
                declare.variable(field(node, "name"), (t) => t.of(field(node, "value")), { isTyped: true });
        },
        value_parameter_pack(node, declare) {
            const { scope } = declare;
            if (isEach(node)) declare.use(node.children[0], (t) => t.named("each", scope, node.startIndex));
        },
        call_suffix: (node, declare) => {
            for (const label of node.namedChildren) if (label.type === "simple_identifier") declare.label(label);
        },
        tuple_expression: (node, declare) => {
            for (const label of node.namedChildren) if (label.fieldName === "name") declare.label(label);
        },
        tuple_type_item: (node, declare) => {
            for (const label of node.namedChildren) if (label.type === "simple_identifier") declare.label(label);
        },
        if_statement: conditions,
        guard_statement: conditions,
        while_statement: conditions,
        for_statement: (node, declare) =>
            bind(field(node, "item").children, (t) => t.item(t.of(field(node, "collection")), "pair"), declare, true),
        switch_pattern(node, declare) {
            const subject = field(node.parent.parent, "expr");
            bind(node.namedChildren[0].children, (t) => t.of(subject), declare);
        },
        catch_block(node, declare) {
            declare.imported("error", (t) => t.literal("Error"));
            if (field(node, "error")) bind(field(node, "error").children, () => null, declare);
        },
        computed_setter: (node, declare) => declare.imported("newValue", (t) => t.type(resultOf(node.parent))),
        willset_clause: (node, declare) =>
            declare.imported("newValue", (t) => t.type(typeOf(child(node.parent.parent, "type_annotation")))),
        didset_clause: (node, declare) =>
            declare.imported("oldValue", (t) => t.type(typeOf(child(node.parent.parent, "type_annotation")))),
    },

    terms: {
        ...Object.fromEntries(
            Object.entries(LITERALS).map(([type, name]) => [type, (_node, t) => t.literal(name, true)]),
        ),
        simple_identifier(node, t) {
            if (/^\$\d+$/.test(node.text))
                return closureParameter(
                    node.scope.closest(({ kind }) => kind === "function")?.node,
                    Number(node.text.slice(1)),
                    t,
                );
            if (isProjected(node.text)) return t.named(node.text.slice(1), node.scope, node.startIndex);
            return node.text === "Self" ? t.class(node.scope) : nameOf(node, t);
        },
        type_identifier(node, t) {
            const outer = node.parent.type === "user_type" ? before(node) : null;
            if (outer) return node.text === "Type" ? t.itself(t.of(outer)) : t.get(t.of(outer), node.text);
            return isSelfType(node) ? t.self(node.scope) : nameOf(node, t);
        },
        user_type: (node, t) => t.of(node.namedChildren.at(-1)),
        type_arguments: (node, t) =>
            t.with(
                t.of(before(node)),
                node.namedChildren.map((type) => t.of(type)),
            ),
        optional_type: fieldOf("wrapped"),
        opaque_type: inner,
        existential_type: inner,
        protocol_composition_type: (node, t) => t.any(node.namedChildren.map((type) => t.of(type))),
        array_type: (node, t) => t.with(t.literal("Array"), [t.of(typeOf(node))]),
        dictionary_type: (node, t) =>
            t.with(
                t.literal("Dictionary"),
                node.namedChildren.map((type) => t.of(type)),
            ),
        function_type: (node, t) =>
            t.function(
                named(field(node, "params")).map((item) => t.type(typeOf(item))),
                t.type(typeOf(node)),
            ),
        tuple_type(node, t) {
            const types = node.namedChildren.map((item) => t.type(typeOf(item)));
            if (!node.namedChildren.some((item) => item.namedChildren.length > 1))
                return types.length === 1 ? types[0] : t.tuple(types);
            return t.object(
                node.namedChildren.flatMap((item, i) => [
                    [String(i), types[i]],
                    [item.namedChildren[0]?.text, types[i]],
                ]),
            );
        },
        self_expression: (node, t) => t.self(node.scope),
        super_expression: (node, t) => t.super(node.scope),
        navigation_expression: (node, t) => t.of(field(node, "suffix")),
        navigation_suffix(node, t) {
            const of = t.of(field(node.parent, "target")),
                name = field(node, "suffix")?.text;
            return name === "init"
                ? of
                : name === "self"
                  ? t.itself(of)
                  : t.get(of, isProjected(name) ? name.slice(1) : name);
        },
        prefix_expression(node, t) {
            const target = field(node, "target");
            if (!isShorthand(node)) return t.of(target);
            const type = t.classOf(expected(node, t));
            return target.text === "init" ? type : t.get(type, target.text);
        },
        key_path_expression: keyPath,
        call_expression(node, t) {
            if (isContinued(node)) return t.of(node.namedChildren[0]);
            const [callee] = node.namedChildren,
                of = t.of(callee);
            if (isSubscript(node)) return t.item(of);
            if (isReference(node) || callee.type === "array_literal" || callee.type === "dictionary_literal") return of;
            const values = argumentsOf(node).map(valueOf),
                result = t.call(given(node, of, t), values.length);
            // `#require(user)` and `XCTUnwrap(user)` give the value itself, if it is there.
            if (isReduce(node) || /^(?:require|XCTUnwrap)$/.test(callee.text))
                return t.first([result, t.of(values[0])]);
            const isMap =
                callee.type === "navigation_expression" && MAPS.has(nameOfSuffix(callee)) && values.length === 1;
            return isMap ? t.mapped(result, t.call(passed(values[0], t))) : result;
        },
        macro_invocation: (node, t) => swift.terms.call_expression(node, t),
        constructor_expression: (node, t) =>
            t.call(given(node, t.of(node.namedChildren[0]), t), argumentsOf(node).length),
        lambda_literal: (node, t) => t.signature(node.opens),
        array_literal: (node, t) =>
            t.with(
                t.literal("Array", true),
                node.namedChildren.slice(0, 1).map((item) => t.of(item)),
            ),
        dictionary_literal: (node, t) =>
            t.with(
                t.literal("Dictionary", true),
                node.namedChildren.slice(0, 2).map((item) => t.of(item)),
            ),
        tuple_expression(node, t) {
            const values = node.namedChildren.filter(({ fieldName }) => fieldName === "value");
            return values.length === 1 ? t.of(values[0]) : t.tuple(values.map((value) => t.of(value)));
        },
        as_expression: (node, t) => t.type(typeOf(node)),
        try_expression: fieldOf("expr"),
        await_expression: fieldOf("expr"),
        postfix_expression: fieldOf("target"),
        directly_assignable_expression: inner,
        additive_expression: operand,
        multiplicative_expression: operand,
        nil_coalescing_expression: (node, t) => t.first([t.of(field(node, "value")), t.of(field(node, "if_nil"))]),
        ternary_expression: (node, t) => t.first([t.of(field(node, "if_true")), t.of(field(node, "if_false"))]),
    },
};

/**
 * The module of each file: a target of a package, or a folder in `Sources` or `Tests`. Other files are in one without a
 * name.
 */
function modulesOf(paths, { swiftTargets = new Map() }) {
    const isIn = (path, folder) => folder === "." || path.startsWith(`${folder}/`);
    const targets = [...swiftTargets]
        .map(([name, folder]) => {
            // The only target of a package can have its files in `Sources` itself.
            const parent = folder.replace(/(?<=(?:^|\/)Sources)\/[^/]+$/, "");
            return { name, folder: paths.some((path) => isIn(path, folder)) ? folder : parent };
        })
        .sort((a, b) => b.folder.length - a.folder.length);
    return new Map(
        paths.map((path) => [
            path,
            targets.find(({ folder }) => isIn(path, folder))?.name ??
                /(?:^|\/)(?:Sources|Tests)\/([^/]+)\//.exec(path)?.[1] ??
                "",
        ]),
    );
}
