/** How C# names, types and calls things. */
import { child, field, named, positionOf } from "./nodes.js";
import {
    always,
    each,
    element,
    entry,
    grouped,
    key,
    mapped,
    nothing,
    others,
    outside,
    pairs,
    parts,
    same,
} from "./outside.js";

const LITERALS = {
    string_literal: "string",
    verbatim_string_literal: "string",
    raw_string_literal: "string",
    interpolated_string_expression: "string",
    character_literal: "char",
    boolean_literal: "bool",
    typeof_expression: "Type",
    is_expression: "bool",
    is_pattern_expression: "bool",
};
/** The type that the end of a number tells: `1L`. */
const SUFFIXES = { u: "uint", l: "long", ul: "ulong", lu: "ulong", f: "float", m: "decimal", d: "double" };
const TESTS = new Set(["==", "!=", "<", ">", "<=", ">=", "&&", "||", "is"]);
/** The types of the standard library, with those that a value of them can become, nearest first. */
const FRACTIONS = ["float", "double", "decimal"],
    LISTS = ["IReadOnlyList", "IReadOnlyCollection", "IEnumerable"],
    CHANGEABLE = ["IList", "ICollection", ...LISTS];
const OUTSIDE_TYPES = {
    sbyte: ["short", "int", "long", ...FRACTIONS],
    byte: ["short", "ushort", "int", "uint", "long", "ulong", ...FRACTIONS],
    short: ["int", "long", ...FRACTIONS],
    ushort: ["int", "uint", "long", "ulong", ...FRACTIONS],
    int: ["long", ...FRACTIONS],
    uint: ["long", "ulong", ...FRACTIONS],
    long: FRACTIONS,
    ulong: FRACTIONS,
    char: ["ushort", "int", "uint", "long", "ulong", ...FRACTIONS],
    float: ["double"],
    double: [],
    decimal: [],
    bool: [],
    object: [],
    BigInteger: [],
    DateTime: ["DateTimeOffset"],
    DateTimeOffset: [],
    TimeSpan: [],
    Guid: [],
    string: ["IEnumerable"],
    Type: ["MemberInfo"],
    Uri: [],
    CultureInfo: ["IFormatProvider"],
    Array: CHANGEABLE,
    List: CHANGEABLE,
    IList: ["ICollection", "IEnumerable"],
    ICollection: ["IEnumerable"],
    IReadOnlyList: LISTS.slice(1),
    IReadOnlyCollection: ["IEnumerable"],
    IEnumerable: [],
    HashSet: ["ISet", "ICollection", "IEnumerable"],
    ISet: ["ICollection", "IEnumerable"],
    Queue: LISTS.slice(1),
    Stack: LISTS.slice(1),
    Dictionary: ["IDictionary", "ICollection", "IEnumerable"],
    IDictionary: ["ICollection", "IEnumerable"],
    Stream: [],
    MemoryStream: ["Stream"],
    FileStream: ["Stream"],
    TextReader: [],
    StringReader: ["TextReader"],
    StreamReader: ["TextReader"],
    TextWriter: [],
    StringWriter: ["TextWriter"],
    StreamWriter: ["TextWriter"],
};
const VALUES = new Set([
    "DateTime",
    "DateTimeOffset",
    "TimeSpan",
    "Guid",
    ...Object.keys(OUTSIDE_TYPES).filter((name) => /^(?!string|object)\p{Ll}/u.test(name)),
    "BigInteger",
]);
/** What `maybe.Value` gives for an `int? maybe`. */
const present = (value) => (value.isNullable ? { ...value, isNullable: false } : null);
/** A list of the same elements. For a type that is not of the standard library, that can be another one. */
const sequence = (value, type) => ({
    ...pairs(value),
    name: Object.hasOwn(OUTSIDE_TYPES, value.name ?? "") ? type : undefined,
});
/** What common members of the standard library give. */
const OUTSIDE_MEMBERS = {
    ...always("ToString Substring Trim Replace ToLower ToUpper", () => outside("string")),
    ...always("Length Count", () => outside("int")),
    ...always(
        "Empty MaxValue MinValue NaN PositiveInfinity NegativeInfinity NewGuid Zero Now UtcNow Parse Format Join Concat",
        ({ name }) => (Object.hasOwn(OUTSIDE_TYPES, name ?? "") ? outside(name) : null),
    ),
    ...each("Dequeue Find GetOrAdd Peek Pop Result", element),
    ...each(
        "Current ElementAt ElementAtOrDefault FirstOrDefault LastOrDefault MaxBy MinBy Single SingleOrDefault",
        entry,
    ),
    // `list.First` has the element, `list.First()` is it.
    ...each("First Last", (value) => (value.name === "LinkedList" ? { ...value, isPassedOn: true } : entry(value))),
    ...each(
        "Append AsEnumerable Cast Distinct DistinctBy Except Intersect OfType OrderBy OrderByDescending Prepend Reverse Skip SkipWhile Take TakeWhile ThenBy ThenByDescending Union Where",
        (value) => sequence(value, "IEnumerable"),
    ),
    ...each("ToArray", (value) => sequence(value, "Array")),
    ...each("ToHashSet", (value) => sequence(value, "HashSet")),
    ...each("ToList", (value) => sequence(value, "List")),
    ...each("ConfigureAwait GetEnumerator", same),
    ...each("Key", key),
    ...each("Keys", (map) => sequence({ ...map, args: map.args.slice(0, 1) }, "IEnumerable")),
    ...each("Values", (map) => sequence({ ...map, args: map.args.slice(-1) }, "IEnumerable")),
    ...each("GroupBy", grouped(parts)),
    ...each("Select SelectMany", others),
    ...each("Add AddRange All Any Clear Contains ContainsKey ForEach Insert Remove", nothing),
    ...always("Value GetValueOrDefault", (value) => present(value) ?? (value.args ? element(value) : null)),
};
const TYPES = /^(?:class|struct|record|interface|enum|delegate)_declaration$/;
/** Types that are written like an annotation but count when the code runs. */
const RUNTIME_TYPES = new Set([
    "object_creation_expression",
    "cast_expression",
    "typeof_expression",
    "declaration_pattern",
    "recursive_pattern",
]);

/** The parameters and the result of the delegates of the standard library. */
const DELEGATES = {
    Func: (types) => [types.slice(0, -1), types.at(-1)],
    Action: (types) => [types, null],
    Predicate: (types, t) => [types, t.literal("bool")],
    EventHandler: (types) => [[null, ...types], null],
    Expression: ([type], t) => {
        const [, params, result] = t.list[type] ?? [];
        return [params ?? [], result];
    },
};

const hasModifier = (node, text) => named(node).some((one) => one.type === "modifier" && one.text === text);
const isInferred = (type) => type?.type === "implicit_type";
const inner = (node, t) => t.of(node.children.at(-1).type === ")" ? node.namedChildren[0] : node.children.at(-1));
/** The name in `Repo<User>`. */
const bare = (name) => (name?.type === "generic_name" ? name.namedChildren[0] : name);
const typeArguments = (name) => (name?.type === "generic_name" ? named(name.namedChildren[1]) : []);
const member = (of) => [of, (node) => bare(field(node, "name"))];
const memberOf = (object) => (node, t) =>
    t.with(
        t.get(object(node, t), bare(field(node, "name"))?.text),
        typeArguments(field(node, "name")).map((type) => t.of(type)),
    );

/** A name with its namespace, as after `using`. */
function fromTop(node, t) {
    const name = node.type === "qualified_name" ? field(node, "name") : node;
    return t.with(
        t.global(node.text.replace(/<.*|\s/gs, "").replace(/^global::/, "")),
        typeArguments(name).map((type) => fromTop(type, t)),
    );
}

const given = (call, of, t) =>
    t.given(
        of,
        csharp.argumentsOf(call).map((one) => (field(one, "name") ? null : t.of(one))),
    );

const called = (call, t) => t.of(field(call, call.type === "invocation_expression" ? "function" : "type"));

/** The type that is written for the place of an expression, as in `List<User> friends = new()`. */
function declaredType(node, t) {
    const { parent } = node;
    switch (parent.type) {
        case "parenthesized_expression":
        case "conditional_expression":
            return declaredType(parent, t);
        case "variable_declarator":
            return t.of(field(parent.parent, "type"));
        case "property_declaration":
            return t.of(field(parent, "type"));
        case "arrow_expression_clause":
            return t.of(field(parent.parent, "returns") ?? field(parent.parent, "type"));
        case "cast_expression":
            return t.of(field(parent, "type"));
        case "return_statement":
            return t.of(csharp.resultOf(parent.scope.closest((scope) => scope.kind === "function").node));
        default:
            return null;
    }
}

/** What an expression has to be, by the place it is in. */
function expected(node, t) {
    const { parent } = node;
    if (parent.parent.type === "argument_list")
        return t.parameter(called(parent.parent.parent, t), named(parent.parent).indexOf(parent));
    if (parent.type === "assignment_expression")
        return parent.parent.type === "initializer_expression"
            ? memberOfKey(field(parent, "left"), t)
            : t.of(field(parent, "left"));
    return t.instance(declaredType(node, t));
}

function lambdaParameter(lambda, position, t) {
    const { parent } = lambda;
    if (parent.type === "argument")
        return t.parameter(called(parent.parent.parent, t), named(parent.parent).indexOf(parent), position);
    return t.parameter(expected(lambda, t), position);
}

/** The value that a pattern is held against. */
function matched(pattern, t) {
    const { parent } = pattern;
    switch (parent.type) {
        case "is_pattern_expression":
            return t.of(field(parent, "expression"));
        case "switch_expression_arm":
            return t.of(parent.parent.namedChildren[0]);
        case "switch_section":
            return t.of(field(parent.parent.parent, "value"));
        case "subpattern":
            return parent.namedChildren[0].type === "identifier" ? memberOfKey(parent.namedChildren[0], t) : null;
        case "and_pattern":
        case "or_pattern":
        case "negated_pattern":
        case "parenthesized_pattern":
            return matched(parent, t);
        default:
            return null;
    }
}

/** The names of the parts of a tuple, if it has any: `(User Owner, int Count)`. */
function namesOf(tuple) {
    const names = named(tuple).map((one) => field(one, "name")?.text ?? null);
    return names.some(Boolean) ? names : undefined;
}

const typed = (node, t) => t.type(field(node, "type"));
const declareTyped = (node, declare) => declare.variable(field(node, "name"), (t) => typed(node, t), { isTyped: true });

/** `var (id, (name, user)) = …` */
function declareParts(pattern, value, declare) {
    for (const name of pattern.namedChildren) {
        const one = (t) => t.at(value(t), positionOf(name));
        if (name.type === "tuple_pattern") declareParts(name, one, declare);
        else declare.variable(name, one, { isTyped: true });
    }
}

/**
 * The value whose member a key names, as in `new User { Name = … }`, `user with { Name = … }`, `{ Name: … }` or
 * `[Limit(Max = 3)]`.
 */
function ownerOfKey(key, t) {
    const { parent } = key,
        list = parent.parent;
    switch (parent.type) {
        case "subpattern":
            return t.of(list.parent);
        case "with_initializer":
            return t.of(list);
        case "attribute_argument":
            return t.type(list.parent);
        default: {
            // `Address = { City = … }` fills the value that `Address` holds.
            const { parent: filled } = list,
                outer =
                    filled.type === "assignment_expression"
                        ? field(filled, "left")
                        : filled.type === "with_initializer"
                          ? filled.namedChildren[0]
                          : null;
            return outer ? memberOfKey(outer, t) : t.of(filled);
        }
    }
}

const memberOfKey = (key, t) => t.get(ownerOfKey(key, t), key.text);

function declareKey(key, declare) {
    declare.label(key);
    declare.use(key, (t) => memberOfKey(key, t));
}

function declareTypeParameter(node, declare) {
    const name = field(node, "name"),
        clause = named(node.parent.parent).find(
            (one) => one.type === "type_parameter_constraints_clause" && one.namedChildren[0].text === name.text,
        );
    declare.typeParameter(name, (t) => t.any(named(clause).map((bound) => t.of(field(bound, "type")))));
}

/**
 * The parameters of `class Service(Repo repo)` are visible in the whole class. Those of a record are its properties.
 */
function declareOfType(node, declare) {
    const name = field(node, "name"),
        type = (t) => typed(node, t);
    declare.label(name);
    if (node.parent.parent.type === "record_declaration") declare.field(name.text, type);
    else if (node.parent.parent.type === "delegate_declaration") declare.parameter(name, type);
    else declare.variable(name, type, { isTyped: true, isTypeParameter: true });
}

function declareParameter(node, declare) {
    if (TYPES.test(node.parent.parent.type)) {
        declareOfType(node, declare);
        return;
    }
    const { scope } = declare,
        name = field(node, "name"),
        type = field(node, "type");
    const isOptional = node.children.some((one) => one.type === "=");
    declare.parameter(
        name,
        (t) => (type ? t.type(type) : lambdaParameter(scope.node, node.parent.namedChildren.indexOf(node), t)),
        { isOptional },
    );
    if (hasModifier(node, "this")) declare.home((t) => t.of(type), { isParameter: true });
}

function declareParameters(node, declare) {
    for (const one of named(node)) if (one.type === "parameter") declareParameter(one, declare);
    const name = field(node, "name"); // `params User[] users` has no node of its own.
    if (name) declare.parameter(name, (t) => typed(node, t), { isRest: true });
}

function declareType(node, declare) {
    if (!field(node, "body")) declare.scope.bodyStart = node.endIndex; // `record Report(User Owner);` is all header.
    for (const parent of named(child(node, "base_list"))) {
        const type = parent.type === "primary_constructor_base_type" ? field(parent, "type") : parent;
        if (type.type !== "argument_list") declare.parent(type, (t) => t.of(type));
    }
}

/** `from user in users`, `join order in orders on …`, `let name = user.Name` */
function declareInQuery(node, declare) {
    const name = field(node, "name") ?? child(node, "identifier"),
        source = node.children.find(({ previousSibling }) => previousSibling?.type === "in");
    const item = (t) => (field(node, "type") ? typed(node, t) : t.item(t.of(source), "pair"));
    declare.variable(name, source ? item : (t) => t.of(node.namedChildren.at(-1)), { isTyped: true });
}

export const csharp = {
    scopes: {
        namespace_declaration: "namespace",
        class_declaration: "class",
        struct_declaration: "class",
        record_declaration: "class",
        interface_declaration: "class",
        enum_declaration: "class",
        delegate_declaration: "class",
        method_declaration: "function",
        constructor_declaration: "function",
        destructor_declaration: "function",
        operator_declaration: "function",
        conversion_operator_declaration: "function",
        indexer_declaration: "function",
        local_function_statement: "function",
        lambda_expression: "function",
        anonymous_method_expression: "function",
        block: "block",
        accessor_declaration: "block",
        for_statement: "block",
        foreach_statement: "block",
        using_statement: "block",
        catch_clause: "block",
        switch_section: "block",
        switch_expression_arm: "block",
        query_expression: "block",
    },
    names: new Set(["identifier"]),
    access: {
        member_access_expression: member("expression"),
        member_binding_expression: member((node) => field(node.parent, "condition")),
        qualified_name: member("qualifier"),
        alias_qualified_name: ["alias", "name"],
    },
    sends: { implicit_object_creation_expression: [] }, // `new()` is a call without a name.
    calls: { invocation_expression: "function", object_creation_expression: "type" },
    carriers: { generic_name: 0, conditional_access_expression: -1 },
    skip: new Set(["using_directive", "file_scoped_namespace_declaration"]),
    builtins: new Set(["_", "global", "nameof"]),
    namespaceOf: (node) => field(node, "name").text,
    isType: (node) =>
        (node.fieldName === "type" && !RUNTIME_TYPES.has(node.parent.type)) ||
        node.fieldName === "returns" ||
        node.type === "type_parameter_constraints_clause",
    isTypeName(node) {
        const { parent, fieldName } = node;
        if (parent.type === "generic_name" || parent.type === "qualified_name") return csharp.isTypeName(parent);
        return (
            fieldName === "type" ||
            fieldName === "returns" ||
            parent.type === "type_argument_list" ||
            parent.type === "base_list" ||
            (parent.type === "as_expression" && fieldName === "right")
        );
    },
    resultOf: (node) => field(node, "returns") ?? field(node, "type"),
    returned: (node) =>
        node.type === "lambda_expression" && field(node, "body").type !== "block" ? [field(node, "body")] : [],
    argumentsOf: (call) =>
        named(field(call, "arguments") ?? child(call, "argument_list")).filter(({ type }) => type === "argument"),
    given,
    choosesByTypes: true,
    countsTypes: true,
    infersExactly: true,
    outsideTypes: OUTSIDE_TYPES,
    outsideMembers: OUTSIDE_MEMBERS,
    /** For the types without the value null, `T?` is another type. */
    takesNull: ({ node, name }) => (node ? node.kind !== "struct" && node.kind !== "enum" : !VALUES.has(name)),
    /** The code of `Shop.Data` also sees the names of `Shop`. */
    visibleSpaces: (namespace) =>
        namespace
            .split(".")
            .map((_, i, names) => names.slice(0, names.length - i).join("."))
            .concat(namespace ? "" : []),
    implicitSelf: true,
    hasNamedConstructors: true,
    hasParts: (node) => hasModifier(node, "partial"),
    replaces: (node) =>
        hasModifier(node, "override")
            ? "class"
            : child(node, "explicit_interface_specifier")
              ? "interface only"
              : hasModifier(node, "new")
                ? "nothing"
                : "interface",

    declare: {
        file_scoped_namespace_declaration: (node, declare) => declare.namespace(field(node, "name").text),
        using_directive(node, declare) {
            const alias = field(node, "name"),
                target = node.namedChildren.at(-1),
                isGlobal = node.children[0].type === "global";
            if (isGlobal)
                declare.star((t) => (alias ? t.object([[alias.text, fromTop(target, t)]]) : fromTop(target, t)), {
                    isGlobal,
                });
            else if (alias) declare.imported(alias.text, (t) => fromTop(target, t));
            else declare.star((t) => fromTop(target, t));
        },
        class_declaration: declareType,
        struct_declaration: declareType,
        record_declaration: declareType,
        interface_declaration: declareType,
        delegate_declaration(node, declare) {
            const { scope } = declare;
            declare.signature(scope, (t) => t.function(t.params(scope), typed(node, t)));
        },
        method_declaration: (node, declare) => {
            declare.scope.isPrivate = hasModifier(node, "private");
        },
        type_parameter: declareTypeParameter,
        parameter_list: declareParameters,
        bracketed_parameter_list: declareParameters,
        implicit_parameter: (node, declare) => declare.parameter(node, (t) => lambdaParameter(node.parent, 0, t)),
        variable_declaration(node, declare) {
            const type = field(node, "type");
            for (const one of named(node).filter((declarator) => declarator.type === "variable_declarator")) {
                const name = field(one, "name"),
                    value = (t) => (isInferred(type) ? t.of(one.namedChildren.at(-1)) : t.type(type));
                if (name) declare.variable(name, value, { isTyped: true });
                else declareParts(one.namedChildren[0], value, declare);
            }
        },
        ...always("catch_declaration event_declaration property_declaration", declareTyped),
        enum_member_declaration: (node, declare) =>
            declare.variable(field(node, "name"), (t) => t.instance(t.class(node.scope)), { isTyped: true }),
        accessor_declaration(node, declare) {
            const { scope } = declare; // `value` in a setter.
            scope.bind("value", { start: 0, scope, value: (t) => typed(node.parent.parent, t) });
        },
        foreach_statement(node, declare) {
            const left = field(node, "left"),
                type = field(node, "type"),
                item = (t) => t.item(t.of(field(node, "right")), "pair");
            if (left.type === "tuple_pattern") declareParts(left, item, declare);
            else if (left.type === "identifier")
                declare.variable(left, (t) => (isInferred(type) ? item(t) : t.type(type)), { isTyped: true });
        },
        declaration_expression(node, declare) {
            const { parent } = node,
                list = parent.parent;
            const value = (t) => {
                if (!isInferred(field(node, "type"))) return typed(node, t);
                if (list.type === "argument_list") return expected(node, t);
                const isLoop = list.parent.type === "foreach_statement",
                    of = t.of(field(list.parent, "right")); // `(var id, User user) = …`
                return t.at(isLoop ? t.item(of, "pair") : of, named(list).indexOf(parent));
            };
            declare.variable(field(node, "name"), value, { isTyped: true });
        },
        declaration_pattern: (node, declare) =>
            declare.variable(
                field(node, "name"),
                (t) => (isInferred(field(node, "type")) ? matched(node, t) : typed(node, t)),
                { isTyped: true },
            ),
        recursive_pattern: (node, declare) =>
            declare.variable(field(node, "name"), (t) => t.of(node), { isTyped: true }),
        subpattern(node, declare) {
            const [name, pattern] = node.namedChildren;
            if (pattern && name.type === "identifier") declareKey(name, declare);
        },
        from_clause: declareInQuery,
        join_clause: declareInQuery,
        let_clause: declareInQuery,
        attribute(node, declare) {
            const name = field(node, "name");
            if (name.type !== "identifier") return;
            declare.label(name);
            declare.use(name, (t) => t.of(node));
        },
        attribute_argument: (node, declare) => {
            if (field(node, "name")) declareKey(field(node, "name"), declare);
        },
        ...always("argument tuple_element", (node, declare) => declare.label(field(node, "name"))),
        ...always("goto_statement labeled_statement", (node, declare) => declare.label(node.namedChildren[0])),
        generic_name(node, declare) {
            declare.label(bare(node));
            if (field(node.parent, "name") !== node) declare.use(bare(node), (t) => t.of(node));
        },
        implicit_object_creation_expression: (node, declare) => declare.use(node, (t) => t.classOf(expected(node, t))),
        assignment_expression(node, declare) {
            const left = field(node, "left");
            if (node.parent.type === "initializer_expression" && left.type === "identifier") declareKey(left, declare);
        },
        with_initializer: (node, declare) => declareKey(node.namedChildren[0], declare),
        anonymous_object_creation_expression(node, declare) {
            for (const one of node.children) if (one.nextSibling?.type === "=") declare.label(one);
        },
    },

    terms: {
        ...Object.fromEntries(Object.entries(LITERALS).map(([type, name]) => [type, (_node, t) => t.literal(name)])),
        integer_literal: (node, t) => t.literal(SUFFIXES[/[ul]*$/i.exec(node.text)[0].toLowerCase()] ?? "int"),
        real_literal: (node, t) => t.literal(SUFFIXES[node.text.at(-1).toLowerCase()] ?? "double"),
        predefined_type: (node, t) =>
            node.parent.type === "member_access_expression" ? t.classOf(t.literal(node.text)) : t.literal(node.text),
        attribute(node, t) {
            const name = field(node, "name"),
                known = (text) => t.named(text, node.scope, node.startIndex, true);
            if (name.type !== "identifier") return t.of(name);
            // `[Audited]` means `AuditedAttribute`, also where there is a class `Audited`, unless that is an attribute
            // itself.
            return t.first([
                known(name.text.replace(/(?:Attribute)?$/, "Attribute")),
                t.under(known(name.text), "Attribute"),
            ]);
        },
        /** `Mode.On` can mean the enum `Mode` where there also is a property with this name. */
        identifier(node, t) {
            const { parent } = node,
                of = t.meant(node);
            if (
                parent.type !== "member_access_expression" ||
                node.fieldName !== "expression" ||
                !/^\p{Lu}/u.test(node.text)
            )
                return of;
            const type = t.named(node.text, node.scope, node.startIndex, true);
            return type === of || of === null ? type : t.constant(of, type, field(parent, "name").text);
        },
        this: (node, t) => t.self(node.parent.scope),
        base: (node, t) => t.super(node.parent.scope),
        member_access_expression: memberOf((node, t) => t.of(field(node, "expression"))),
        member_binding_expression: memberOf((node, t) => t.of(field(node.parent, "condition"))),
        qualified_name: memberOf((node, t) => t.of(field(node, "qualifier"))),
        alias_qualified_name: (node, t) =>
            field(node, "alias").text === "global"
                ? t.global(field(node, "name").text)
                : t.get(t.of(field(node, "alias")), field(node, "name").text),
        element_binding_expression: (node, t) => t.item(t.of(field(node.parent, "condition"))),
        element_access_expression: (node, t) => t.item(t.of(field(node, "expression"))),
        generic_name(node, t) {
            const [name] = node.namedChildren,
                types = typeArguments(node).map((type) => t.of(type)),
                own = t.with(t.of(name), types);
            const instances = () => types.map((type) => t.instance(type));
            if (Object.hasOwn(DELEGATES, name.text))
                return t.otherwise(own, t.function(...DELEGATES[name.text](instances(), t)));
            if (name.text === "IGrouping")
                return t.otherwise(
                    own,
                    t.extended(t.with(t.literal(), types.slice(1)), [["Key", () => instances()[0]]]),
                );
            return /^(?:Value)?Task$/.test(name.text) ? t.promise(types[0]) : own;
        },
        nullable_type: (node, t) => t.nullable(t.of(field(node, "type"))),
        ...always("array_creation_expression ref_type scoped_type", (node, t) => t.of(field(node, "type"))),
        array_type: (node, t) => t.with(t.literal("Array"), [t.of(field(node, "type"))]),
        tuple_type: (node, t) =>
            t.tuple(
                named(node).map((one) => t.of(field(one, "type"))),
                namesOf(node),
            ),
        invocation_expression(node, t) {
            const called = field(node, "function"),
                args = csharp.argumentsOf(node);
            return mapped(
                t.call(given(node, t.of(called), t), args.length),
                field(called, "name")?.text,
                args[0],
                t,
                "IEnumerable",
            );
        },
        object_creation_expression: (node, t) => t.exactly(t.of(field(node, "type"))),
        implicit_object_creation_expression: (node, t) => expected(node, t),
        anonymous_object_creation_expression(node, t) {
            const members = [];
            for (const one of named(node)) {
                if (one.nextSibling?.type === "=") members.push([one.text, t.instance(t.of(one.nextNamedSibling))]);
                else if (one.previousSibling?.type !== "=")
                    members.push([(field(one, "name") ?? one).text, t.instance(t.of(one))]);
            }
            return t.object(members);
        },
        implicit_array_creation_expression: (node, t) =>
            t.with(t.literal("Array"), [t.of(child(node, "initializer_expression")?.namedChildren[0])]),
        await_expression: (node, t) => t.awaited(inner(node, t)),
        ...always(
            "argument arrow_expression_clause checked_expression conditional_access_expression parenthesized_expression",
            inner,
        ),
        postfix_unary_expression: (node, t) => t.of(node.children[0]), // `boss!`
        assignment_expression: (node, t) => t.of(field(node, "left")),
        conditional_expression: (node, t) =>
            t.first([t.of(field(node, "consequence")), t.of(field(node, "alternative"))]),
        switch_expression: (node, t) =>
            t.first(
                named(node)
                    .slice(1)
                    .map((arm) => t.of(arm.namedChildren.at(-1))),
            ),
        binary_expression(node, t) {
            const [left, right] = [field(node, "left"), field(node, "right")].map((one) => t.of(one)),
                { type } = node.children[1];
            return type === "??"
                ? t.first([left, right])
                : TESTS.has(type)
                  ? t.literal("bool")
                  : left === t.literal("string")
                    ? left
                    : left === right || right === t.literal("string")
                      ? right
                      : null;
        },
        prefix_unary_expression: (node, t) => t.of(node.children[1]),
        ...always("cast_expression default_expression", typed),
        as_expression: (node, t) => t.type(field(node, "right")),
        recursive_pattern: (node, t) => (field(node, "type") ? typed(node, t) : matched(node, t)),
        with_expression: (node, t) => t.of(node.namedChildren[0]),
        query_expression: (node, t) => t.with(t.literal(), [t.of(child(node, "select_clause")?.namedChildren[0])]),
        tuple_expression: (node, t) =>
            t.tuple(
                named(node).map((one) => t.of(one)),
                namesOf(node),
            ),
        ...always("anonymous_method_expression lambda_expression", (node, t) => t.signature(node.opens)),
    },
};
