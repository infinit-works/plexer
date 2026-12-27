/** How Java names, types and calls things. */
import { USE } from "./collect.js";
import { field, inner, named, part, positionOf } from "./nodes.js";
import { always, COMMON_MEMBERS, each, element, guessed, key, mapped, pairs, same } from "./outside.js";

const LITERALS = {
    string_literal: "String",
    character_literal: "char",
    decimal_integer_literal: "int",
    decimal_floating_point_literal: "double",
    true: "boolean",
    false: "boolean",
};
/** What members of lists, maps and optional values have here beside the common names. */
const OUTSIDE_MEMBERS = {
    ...COMMON_MEMBERS,
    ...each(
        "element getAndSet getFirst getLast getNow getValue join orElse orElseGet orElseThrow peekFirst peekLast poll pollFirst pollLast putIfAbsent removeFirst removeLast",
        element,
    ),
    ...each(
        "boxed descendingIterator dropWhile findAny findFirst listIterator max min or parallel parallelStream sequential subList takeWhile toArray unordered whenComplete",
        same,
    ),
    ...each("entrySet", pairs),
    ...each("keySet", COMMON_MEMBERS.keys),
    ...each("getKey", key),
    ...each("peek", (value) => (/(?:Deque|List|Queue|Stack)$/.test(value.name) ? element(value) : same(value))),
    // The function that a map gets has parameters for the key and the value.
    ...each("compute computeIfAbsent computeIfPresent forEach replaceAll", (value) => ({
        ...element(value),
        takes: value.args,
    })),
    ...each("merge", (value) =>
        value.args.length === 2 ? { ...element(value), takes: [element(value), element(value)] } : null,
    ),
    ...each("reduce", (value) => ({
        ...same(value),
        isPassedOn: true,
        takes: [guessed(element(value), true), element(value)],
    })), // An optional value, or with a start the value itself.
};
const isAnonymous = (node) =>
    node.type === "class_body" &&
    (node.parent.type === "object_creation_expression" || node.parent.type === "enum_constant");
const bodyOfClass = (node) => (isAnonymous(node) ? "class" : null);

/**
 * The type that an expression has to fit, for a lambda or a method reference: that of a variable, a parameter or a
 * result.
 */
function expected(node, t) {
    const { parent } = node;
    switch (parent.type) {
        case "parenthesized_expression":
        case "ternary_expression":
            return expected(parent, t);
        case "argument_list":
            return t.parameter(calledBy(parent.parent, t), named(parent).indexOf(node));
        case "variable_declarator":
            return t.type(field(parent.parent, "type"));
        case "assignment_expression":
            return t.of(field(parent, "left"));
        case "cast_expression":
            return t.type(field(parent, "type"));
        case "return_statement":
            return t.result(node.scope.closest((scope) => scope.kind === "function"));
        default:
            return null;
    }
}

const calledBy = (call, t) => (call.type === "method_invocation" ? t.called(call) : t.of(field(call, "type")));

const isOfType = (node) => !node || /^\p{Lu}/u.test(node.text);
/**
 * A parameter of a lambda without its type, from the call that the lambda is passed to. That can itself make a
 * function, as `Collectors.groupingBy(user -> …)` does.
 */
function lambdaParameter(lambda, position, t) {
    const { parent } = lambda;
    if (parent.type !== "argument_list") return t.parameter(expected(lambda, t), position);
    const call = parent.parent,
        own = t.parameter(calledBy(call, t), named(parent).indexOf(lambda), position);
    return call.type === "method_invocation" && call.parent.type === "argument_list" && isOfType(field(call, "object"))
        ? t.otherwise(own, t.guess(lambdaParameter(call, position, t)))
        : own;
}

/** What `collect(Collectors.groupingBy(…))` gives: a map of lists. */
function grouped(call, t) {
    const [by] = field(call, "name").text === "collect" ? java.argumentsOf(call) : [],
        isGroup = by?.type === "method_invocation" && /^(?:groupingBy|partitioningBy)$/.test(field(by, "name").text);
    return isGroup && java.argumentsOf(by).length === 1
        ? t.with(t.literal("Map"), [t.literal(), t.with(t.literal("List"), [t.item(t.of(field(call, "object")))])])
        : null;
}

const parents = (relation) => (node, declare) => {
    for (const parent of node.namedChildren.flatMap((child) =>
        child.type === "type_list" ? child.namedChildren : [child],
    ))
        declare.parent(parent, (t) => t.of(parent), relation);
};

const isLeaving = (body) =>
    /^(?:return|throw|break|continue|yield)_statement$/.test(
        (body?.type === "block" ? named(body).at(-1) : body)?.type,
    );

/**
 * A variable of a pattern. After the `if` around it, it is gone, unless the code there only runs for a match: `if
 * (!(shape instanceof Circle c)) return;`.
 */
function declarePattern(node, name, value, declare) {
    let around = node,
        isMatch = true;
    for (; !/_(?:statement|declaration|rule)$/.test(around.type); around = around.parent)
        if (field(around, "operator")?.type === "!") isMatch = !isMatch;
    const isGone = around.type === "if_statement" && !isLeaving(field(around, isMatch ? "alternative" : "consequence"));
    declare.variable(name, value, { isTyped: true, end: isGone ? around.endIndex : undefined });
}

const switchAround = (label) => {
    let node = label;
    while (node.type !== "switch_expression") node = node.parent;
    return node;
};
const isInferred = (type) => type?.type === "type_identifier" && type.text === "var";

export const java = {
    scopes: {
        class_declaration: "class",
        interface_declaration: "class",
        enum_declaration: "class",
        record_declaration: "class",
        annotation_type_declaration: "class",
        class_body: bodyOfClass,
        method_declaration: "function",
        constructor_declaration: "function",
        annotation_type_element_declaration: "function",
        lambda_expression: "function",
        block: "block",
        constructor_body: "block",
        for_statement: "block",
        enhanced_for_statement: "block",
        try_with_resources_statement: "block",
        catch_clause: "block",
        switch_rule: "block",
        switch_block_statement_group: "block",
    },
    names: new Set(["identifier", "type_identifier"]),
    access: {
        field_access: ["object", "field"],
        scoped_type_identifier: [0, -1],
        scoped_identifier: ["scope", "name"],
        method_reference: [0, -1],
    },
    sends: { method_invocation: ["object", "name"] },
    calls: { object_creation_expression: "type" },
    carriers: { generic_type: 0 },
    skip: new Set(["package_declaration", "import_declaration", "break_statement", "continue_statement", "dimensions"]),
    builtins: new Set(["var"]),
    definitionOf: (node) => (isAnonymous(node) ? node.parent : node),
    nameOf: (node) => field(node, "name"),
    sourceOf: (node) => (node.type === "field_declaration" ? field(node, "declarator") : node),
    isType: (node) =>
        node.fieldName === "type" &&
        node.parent.type !== "object_creation_expression" &&
        node.parent.type !== "cast_expression",
    resultOf: (node) => (node.type === "constructor_declaration" ? null : field(node, "type")),
    bodyOf: (node) => field(node, node.type === "record_declaration" ? "parameters" : "body") ?? node,
    returned: (node) =>
        node.type === "lambda_expression" && field(node, "body")?.type !== "block" ? [field(node, "body")] : [],
    argumentsOf: (call) => named(field(call, "arguments")),
    visibleSpaces: (namespace) => [namespace],
    outsideMembers: OUTSIDE_MEMBERS,
    implicitSelf: true,
    hasNamedConstructors: true,
    callsOnlyMethods: true,
    isTypeName: (node) => node.type === "type_identifier",
    /** A property of Kotlin has methods here. */
    accessors(name) {
        const [, property] = /^(?:get|set|is)(\p{Lu}.*)$/u.exec(name) ?? [];
        return property ? [property[0].toLowerCase() + property.slice(1), `is${property}`] : [];
    },

    declare: {
        package_declaration: (node, declare) => declare.namespace(node.namedChildren.at(-1).text),
        import_declaration(node, declare) {
            const path = node.namedChildren.find((child) => /identifier$/.test(child.type)).text;
            if (node.namedChildren.some((child) => child.type === "asterisk")) declare.star((t) => t.global(path));
            else declare.imported(path.split(".").at(-1), (t) => t.global(path));
        },
        type_parameter(node, declare) {
            const [name, bound] = named(node).filter((child) => !child.type.endsWith("annotation"));
            declare.typeParameter(name, (t) =>
                bound ? t.any(named(bound).map((type) => t.of(type))) : t.literal("Object"),
            );
        },
        superclass: parents(USE.EXTENDS),
        ...always("extends_interfaces super_interfaces", parents(USE.IMPLEMENTS)),
        class_body(node, declare) {
            const type = isAnonymous(node) && field(node.parent, "type");
            if (type) declare.parent(type, (t) => t.of(type), USE.IMPLEMENTS);
            else if (isAnonymous(node)) declare.parent(node, (t) => t.class(node.parent.scope), null);
        },
        enum_constant: (node, declare) =>
            declare.variable(field(node, "name"), (t) => t.instance(t.class(node.scope)), { isTyped: true }),
        ...always("constant_declaration field_declaration local_variable_declaration", (node, declare) => {
            const type = field(node, "type");
            for (const one of node.childrenForFieldName("declarator"))
                declare.variable(
                    field(one, "name"),
                    (t) => (isInferred(type) ? t.of(field(one, "value")) : t.type(type)),
                    { isTyped: true },
                );
        }),
        resource(node, declare) {
            if (field(node, "name"))
                declare.variable(
                    field(node, "name"),
                    (t) => (isInferred(field(node, "type")) ? t.of(field(node, "value")) : t.type(field(node, "type"))),
                    { isTyped: true },
                );
        },
        enhanced_for_statement(node, declare) {
            const type = field(node, "type");
            declare.variable(
                field(node, "name"),
                (t) => (isInferred(type) ? t.item(t.of(field(node, "value"))) : t.type(type)),
                { isTyped: true },
            );
        },
        formal_parameter(node, declare) {
            const value = (t) => (isInferred(field(node, "type")) ? null : t.type(field(node, "type")));
            if (node.parent.parent.type !== "record_declaration") {
                declare.parameter(field(node, "name"), value);
                return;
            }
            declare.label(field(node, "name"));
            declare.field(field(node, "name").text, (t) => t.function([], value(t)));
            declare.parameter(null, value);
        },
        spread_parameter(node, declare) {
            const [type, name] = named(node).filter((child) => child.type !== "modifiers");
            declare.parameter(field(name, "name") ?? name, (t) => t.with(t.literal(), [t.of(type)]), { isRest: true });
        },
        lambda_expression(node, declare) {
            const parameters = field(node, "parameters");
            const names =
                parameters.type === "identifier"
                    ? [parameters]
                    : parameters.type === "inferred_parameters"
                      ? named(parameters)
                      : [];
            names.forEach((name, i) => declare.parameter(name, (t) => lambdaParameter(node, i, t)));
        },
        catch_formal_parameter(node, declare) {
            const types = node.namedChildren.find((child) => child.type === "catch_type");
            declare.variable(field(node, "name"), (t) => t.any(named(types).map((type) => t.type(type))), {
                isTyped: true,
            });
        },
        instanceof_expression: (node, declare) => {
            if (field(node, "name"))
                declarePattern(node, field(node, "name"), (t) => t.type(field(node, "right")), declare);
        },
        type_pattern: (node, declare) =>
            declarePattern(node, node.namedChildren[1], (t) => t.type(node.namedChildren[0]), declare),
        record_pattern_component(node, declare) {
            const [type, name] = node.namedChildren,
                record = node.parent.parent.namedChildren[0];
            declarePattern(
                node,
                name,
                (t) => (isInferred(type) ? t.at(t.type(record), positionOf(node)) : t.type(type)),
                declare,
            );
        },
        element_value_pair: (node, declare) => declare.label(field(node, "key")),
        switch_label(node, declare) {
            const of = field(switchAround(node), "condition");
            for (const name of node.namedChildren)
                if (name.type === "identifier") {
                    declare.label(name);
                    // `case RED` names a constant of the enum.
                    declare.use(name, (t) => t.first([t.get(t.of(of), name.text), t.of(name)]));
                }
        },
        labeled_statement: (node, declare) => declare.label(node.namedChildren[0]),
    },

    terms: {
        ...Object.fromEntries(Object.entries(LITERALS).map(([type, name]) => [type, (_node, t) => t.literal(name)])),
        /** `Inner` in `outer.new Inner()` belongs to the class of `outer`. */
        type_identifier(node, t) {
            const creation = node.parent.type === "generic_type" ? node.parent.parent : node.parent;
            return creation.type === "object_creation_expression" && creation.children[0].type !== "new"
                ? t.get(t.classOf(t.of(creation.namedChildren[0])), node.text)
                : t.meant(node);
        },
        object_creation_expression: (node, t) => t.call(t.of(field(node, "type")), java.argumentsOf(node).length),
        method_invocation: (node, t) =>
            t.otherwise(
                mapped(
                    t.call(t.called(node), java.argumentsOf(node).length),
                    field(node, "name").text,
                    java.argumentsOf(node)[0],
                    t,
                ),
                grouped(node, t),
            ),
        this: (node, t) => t.self(node.scope),
        super: (node, t) => t.super(node.scope),
        field_access(node, t) {
            const name = field(node, "field"),
                of = t.of(field(node, "object"));
            if (name?.type === "this") return t.instance(of); // `Outer.this`
            return field(node, "object").type === "super" || node.namedChildren.some((child) => child.type === "super")
                ? t.super(node.scope)
                : t.get(of, name?.text);
        },
        method_reference(node, t) {
            const [of] = node.namedChildren,
                name = part(node, -1);
            // `Map.Entry::getValue` can be that member of what the function gets.
            return node.children.at(-1).type === "new"
                ? t.of(of)
                : t.otherwise(
                      t.get(t.of(of), name.text),
                      isOfType(of) ? t.guess(t.get(lambdaParameter(node, 0, t), name.text)) : null,
                  );
        },
        generic_type: (node, t) =>
            t.with(
                inner(node, t),
                named(node.namedChildren.at(-1)).map((type) => t.of(type)),
            ),
        ...always("annotated_type wildcard", (node, t) => t.of(node.namedChildren.at(-1))),
        array_type: (node, t) => t.with(t.literal(), [t.of(field(node, "element"))]),
        ...always("floating_point_type integral_type", (node, t) => t.literal(node.text)),
        boolean_type: (_node, t) => t.literal("boolean"),
        void_type: (_node, t) => t.literal("void"),
        array_access: (node, t) => t.item(t.of(field(node, "array"))),
        array_creation_expression: (node, t) => t.with(t.literal(), [t.of(field(node, "type"))]),
        cast_expression: (node, t) => t.type(field(node, "type")),
        parenthesized_expression: inner,
        assignment_expression: (node, t) => t.of(field(node, "left")),
        ternary_expression: (node, t) => t.first([t.of(field(node, "consequence")), t.of(field(node, "alternative"))]),
        switch_expression: () => null,
        class_literal: (_node, t) => t.literal("Class"),
        lambda_expression: (node, t) => t.signature(node.opens),
    },
};
