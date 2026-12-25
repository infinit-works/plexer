/** How Go names, types and calls things. */
import { posix } from "node:path";
import { named } from "./nodes.js";

const RUNTIME_TYPES = new Set(["composite_literal", "type_conversion_expression", "type_assertion_expression", "keyed_element", "generic_type"]);

/** The type of a literal in braces. An inner literal can leave it out: `[]Point{{1, 2}}`. */
function literalType(body, t) {
    const { parent } = body;
    if (parent.type === "composite_literal") return t.of(parent.childForFieldName("type"));
    const outer = parent.type === "keyed_element" ? parent.parent : parent.parent?.type === "keyed_element" ? parent.parent.parent : parent.parent;
    return outer?.type === "literal_value" ? t.item(literalType(outer, t)) : null;
}

function declareValues(node, names, values, type, declare) {
    const after = { after: node };
    names.forEach((name, i) => {
        if (name.type !== "identifier" || name.text === "_") return;
        if (type) declare.variable(name, (t) => t.type(type), { isTyped: true });
        else if (values.length === names.length) declare.variable(name, (t) => t.of(values[i]), after);
        else if (values[0]?.type === "call_expression") declare.variable(name, (t) => t.at(t.of(values[0]), i), after);
        else declare.variable(name, (t) => (i === 0 ? t.of(values[0]) : null), after); // `value, ok := cache[key]`
    });
}

export const go = {
    scopes: {
        function_declaration: "function", method_declaration: "function", func_literal: "function", function_type: "function", method_elem: "function",
        type_spec: "class", type_alias: "class",
        block: "block", for_statement: "block", if_statement: "block", type_case: "block", expression_case: "block", communication_case: "block",
    },
    names: new Set(["identifier", "type_identifier", "package_identifier"]),
    access: { selector_expression: ["operand", "field"], qualified_type: ["package", "name"] },
    calls: { call_expression: "function", type_conversion_expression: "type" },
    carriers: { generic_type: "type" },
    skip: new Set(["import_declaration", "comment", "package_clause", "label_name"]),
    builtins: new Set([
        "any", "bool", "byte", "comparable", "complex64", "complex128", "error", "float32", "float64", "int", "int8", "int16", "int32", "int64",
        "rune", "string", "uint", "uint8", "uint16", "uint32", "uint64", "uintptr", "true", "false", "iota", "nil", "_",
        "append", "cap", "clear", "close", "complex", "copy", "delete", "imag", "len", "make", "max", "min", "new", "panic", "print", "println", "real", "recover",
    ]),
    isType: (node) => (node.fieldName === "type" && !RUNTIME_TYPES.has(node.parent.type)) || node.fieldName === "result",
    resultOf: (node) => node.childForFieldName("result"),

    declare: {
        type_parameter_declaration(node, declare) {
            const bound = node.childForFieldName("type");
            for (const name of node.childrenForFieldName("name")) declare.typeParameter(name, (t) => t.of(bound));
        },
        parameter_declaration(node, declare) {
            const type = node.childForFieldName("type"), names = node.childrenForFieldName("name"), value = (t) => t.type(type);
            if (node.parent.fieldName === "receiver") {
                declare.variable(names[0], value, { isTyped: true });
                declare.home((t) => t.of(type));
                const generic = type.type === "pointer_type" ? type.namedChildren[0] : type;
                named(generic.childForFieldName("type_arguments")).forEach((argument, i) => declare.variable(argument.namedChildren[0], (t) => t.param(i)));
            } else if (node.parent.fieldName !== "result") for (const name of names.length ? names : [null]) declare.parameter(name, value);
            else for (const name of names) declare.variable(name, value, { isTyped: true });
        },
        variadic_parameter_declaration(node, declare) {
            const type = node.childForFieldName("type");
            declare.parameter(node.childForFieldName("name"), (t) => t.with(t.literal(), [t.of(type)]));
        },
        var_spec: (node, declare) => declareValues(node, node.childrenForFieldName("name"), named(node.childForFieldName("value")), node.childForFieldName("type"), declare),
        const_spec: (node, declare) => declareValues(node, node.childrenForFieldName("name"), named(node.childForFieldName("value")), node.childForFieldName("type"), declare),
        short_var_declaration: (node, declare) => declareValues(node, named(node.childForFieldName("left")), named(node.childForFieldName("right")), null, declare),
        range_clause(node, declare) {
            const [key, value] = named(node.childForFieldName("left")), over = node.childForFieldName("right");
            if (node.children.every((c) => c.type !== ":=")) return;
            declare.variable(key);
            declare.variable(value, (t) => t.item(t.of(over)));
        },
        type_case(node, declare) {
            const alias = named(node.parent.childForFieldName("alias"))[0], types = node.childrenForFieldName("type");
            if (alias) declare.scope.bind(alias.text, { start: node.startIndex, scope: declare.scope, value: (t) => (types.length === 1 ? t.type(types[0]) : null) });
        },
        type_switch_statement(node, declare) { for (const alias of named(node.childForFieldName("alias"))) declare.variable(alias); },
        field_declaration(node, declare) {
            const type = node.childForFieldName("type"), names = node.childrenForFieldName("name"), value = (t) => t.type(type);
            for (const name of names) declare.field(name.text, value);
            if (names.length) return;
            declare.parent(type, (t) => t.of(type));
            declare.field(type.text.replace(/\[.*$/s, "").split(".").at(-1), value);
        },
        type_elem(node, declare) { for (const type of node.namedChildren) declare.parent(type, (t) => t.of(type)); },
        type_spec(node, declare) {
            const type = node.childForFieldName("type");
            if (type.type !== "struct_type" && type.type !== "interface_type") declare.alias((t) => t.of(type));
        },
        type_alias(node, declare) { go.declare.type_spec(node, declare); },
        keyed_element(node, declare) {
            const key = node.namedChildren[0]?.namedChildren[0];
            if (key?.type !== "identifier") return;
            declare.label(key);
            declare.use(key, (t) => t.get(t.instance(literalType(node.parent, t)), key.text));
        },
    },

    terms: {
        call_expression(node, t) {
            const called = node.childForFieldName("function"), args = named(node.childForFieldName("arguments"));
            if (called.text === "new" || called.text === "make") return t.type(args[0]);
            if (called.text === "append") return t.of(args[0]);
            return t.call(t.of(called), args.length);
        },
        unary_expression(node, t) {
            const value = t.of(node.childForFieldName("operand"));
            return node.childForFieldName("operator").text === "<-" ? t.item(value) : value;
        },
        pointer_type: (node, t) => t.of(node.namedChildren[0]),
        parenthesized_type: (node, t) => t.of(node.namedChildren[0]),
        parenthesized_expression: (node, t) => t.of(node.namedChildren[0]),
        type_elem: (node, t) => t.first(node.namedChildren.map((type) => t.of(type))),
        type_constraint: (node, t) => t.first(node.namedChildren.map((type) => t.of(type))),
        composite_literal: (node, t) => t.type(node.childForFieldName("type")),
        type_assertion_expression: (node, t) => t.type(node.childForFieldName("type")),
        // `First[User](users)` looks like the conversion to a generic type, and may be a call.
        type_conversion_expression: (node, t) => t.call(t.of(node.childForFieldName("type")), 1),
        slice_type: (node, t) => t.with(t.literal(), [t.of(node.childForFieldName("element"))]),
        array_type: (node, t) => t.with(t.literal(), [t.of(node.childForFieldName("element"))]),
        implicit_length_array_type: (node, t) => t.with(t.literal(), [t.of(node.childForFieldName("element"))]),
        map_type: (node, t) => t.with(t.literal(), [t.of(node.childForFieldName("key")), t.of(node.childForFieldName("value"))]),
        channel_type: (node, t) => t.with(t.literal(), [t.of(node.childForFieldName("value"))]),
        index_expression: (node, t) => t.item(t.of(node.childForFieldName("operand"))),
        slice_expression: (node, t) => t.of(node.childForFieldName("operand")),
        generic_type: (node, t) => t.with(t.of(node.childForFieldName("type")), named(node.childForFieldName("type_arguments")).map((type) => t.of(type))),
        parameter_list(node, t) {
            const types = node.namedChildren.flatMap((p) => Array(Math.max(1, p.childrenForFieldName("name").length)).fill(p.childForFieldName("type")));
            return types.length === 1 ? t.of(types[0]) : t.tuple(types.map((type) => t.of(type)));
        },
        func_literal: (node, t) => t.signature(node.opens),
        function_type: (node, t) => t.signature(node.opens),
        interpreted_string_literal: (_node, t) => t.literal(),
        raw_string_literal: (_node, t) => t.literal(),
        int_literal: (_node, t) => t.literal(),
        float_literal: (_node, t) => t.literal(),
    },

    /** A type satisfies an interface without naming it. */
    isStructural: true,

    /** Files of the same directory share their names. Those of tests are only visible to tests. */
    isVisible: (from, to) => posix.dirname(from) === posix.dirname(to) && (!to.endsWith("_test.go") || from.endsWith("_test.go")),
};
