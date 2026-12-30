/** How Go names, types and calls things. */
import { posix } from "node:path";
import { descendants } from "../extract/lang-helpers.js";
import { child, field, inner, named } from "./nodes.js";
import { always } from "./outside.js";

/** What an import statement imports. */
export const goImportSpecifier = (node) =>
    (node.childForFieldName("path") ?? node.namedChildren.at(-1))?.text.replace(/^["`]|["`]$/g, "") ?? null;

const RUNTIME_TYPES = new Set([
    "composite_literal",
    "type_conversion_expression",
    "type_assertion_expression",
    "keyed_element",
    "generic_type",
]);

/** The literal in braces around another one, which can leave out its type: `[]Point{{1, 2}}`. */
function outerLiteral({ parent }) {
    const outer =
        parent.type === "keyed_element"
            ? parent.parent
            : parent.parent?.type === "keyed_element"
              ? parent.parent.parent
              : parent.parent;
    return parent.type !== "composite_literal" && outer?.type === "literal_value" ? outer : null;
}

function literalType(body, t) {
    const outer = outerLiteral(body);
    return outer ? t.item(literalType(outer, t)) : t.of(field(body.parent, "type"));
}

/** The same as a node, as far as the literal itself tells it. */
function literalTypeNode(body) {
    const outer = outerLiteral(body),
        around = outer && literalTypeNode(outer);
    return outer ? (field(around, "value") ?? field(around, "element")) : field(body.parent, "type");
}

function bindAll(node, names, values, declare, type = field(node, "type")) {
    const after = { after: node };
    names.forEach((name, i) => {
        if (name.type !== "identifier" || name.text === "_") return;
        if (type) declare.variable(name, (t) => t.type(type), { isTyped: true, ...after });
        else if (values.length === names.length) declare.variable(name, (t) => t.of(values[i]), after);
        else if (values[0]?.type === "call_expression") declare.variable(name, (t) => t.at(t.of(values[0]), i), after);
        else declare.variable(name, (t) => (i === 0 ? t.of(values[0]) : null), after); // `value, ok := cache[key]`
    });
}

/** Whether the index in `New[User]()` can be a type, by its look alone. */
const namesType = ({ text }) => /^\*|^(?:\w+\.)?\p{Lu}/u.test(text);

const IN_INDEX = new Set(["generic_type", "pointer_type", "qualified_type", "type_arguments", "type_elem"]);

/** Whether a name is in `handlers[r.kind](r)`, which looks like the conversion to a generic type. */
const canBeValue = ({ parent }) =>
    IN_INDEX.has(parent.type) ? canBeValue(parent) : parent.type === "type_conversion_expression";

export const go = {
    scopes: {
        function_declaration: "function",
        method_declaration: "function",
        func_literal: "function",
        function_type: "function",
        method_elem: "function",
        type_spec: "class",
        type_alias: "class",
        block: "block",
        for_statement: "block",
        if_statement: "block",
        type_case: "block",
        expression_case: "block",
        communication_case: "block",
    },
    names: new Set(["identifier", "type_identifier", "package_identifier"]),
    access: { selector_expression: ["operand", "field"], qualified_type: ["package", "name"] },
    calls: { call_expression: "function", type_conversion_expression: "type" },
    carriers: {
        generic_type: "type",
        index_expression: (node) => (namesType(field(node, "index")) ? field(node, "operand") : null),
    },
    skip: new Set(["import_declaration", "package_clause", "label_name"]),
    isTypeName: (node) => node.type !== "identifier" && !canBeValue(node),
    builtins: new Set([
        "any",
        "bool",
        "byte",
        "comparable",
        "complex64",
        "complex128",
        "error",
        "float32",
        "float64",
        "int",
        "int8",
        "int16",
        "int32",
        "int64",
        "rune",
        "string",
        "uint",
        "uint8",
        "uint16",
        "uint32",
        "uint64",
        "uintptr",
        "true",
        "false",
        "iota",
        "nil",
        "_",
    ]),
    isType: (node) =>
        (node.fieldName === "type" && !RUNTIME_TYPES.has(node.parent.type)) || node.fieldName === "result",
    resultOf: (node) => field(node, "result"),

    declare: {
        import_declaration(node, declare) {
            for (const { parent } of descendants(node, "dot")) declare.star((t) => t.module(goImportSpecifier(parent)));
        },
        type_parameter_declaration(node, declare) {
            const bound = field(node, "type");
            for (const name of node.childrenForFieldName("name")) declare.typeParameter(name, (t) => t.of(bound));
        },
        parameter_declaration(node, declare) {
            const type = field(node, "type"),
                names = node.childrenForFieldName("name"),
                value = (t) => t.type(type);
            if (node.parent.fieldName === "receiver") {
                declare.variable(names[0], value, { isTyped: true });
                declare.home((t) => t.of(type));
                const args = named(
                    field(type.type === "pointer_type" ? type.namedChildren[0] : type, "type_arguments"),
                );
                args.forEach((one, i) =>
                    declare.variable(one.namedChildren[0], (t) => t.param(i), { isTypeParameter: true }),
                );
            } else if (node.parent.fieldName !== "result")
                for (const name of names.length ? names : [null]) declare.parameter(name, value);
            else for (const name of names) declare.variable(name, value, { isTyped: true });
        },
        variadic_parameter_declaration(node, declare) {
            const type = field(node, "type");
            declare.parameter(field(node, "name"), (t) => t.with(t.literal(), [t.of(type)]), {
                isTyped: true,
                isRest: true,
            });
        },
        var_spec: (node, declare) =>
            bindAll(node, node.childrenForFieldName("name"), named(field(node, "value")), declare),
        const_spec(node, declare) {
            let type = field(node, "type"),
                values = named(field(node, "value"));
            if (!type && !values.length) {
                for (
                    let prev = node.previousNamedSibling;
                    prev?.type === "const_spec";
                    prev = prev.previousNamedSibling
                ) {
                    const pt = field(prev, "type"),
                        pv = named(field(prev, "value"));
                    if (pt || pv.length) {
                        type = pt;
                        values = pv;
                        break;
                    }
                }
            }
            bindAll(node, node.childrenForFieldName("name"), values, declare, type);
        },
        short_var_declaration: (node, declare) =>
            bindAll(node, named(field(node, "left")), named(field(node, "right")), declare),
        range_clause(node, declare) {
            const [key, value] = named(field(node, "left")),
                over = field(node, "right");
            if (node.children.every((c) => c.type !== ":=")) return;
            declare.variable(key, (t) => t.at(t.item(t.of(over), "pair"), 0), { after: node });
            declare.variable(value, (t) => t.item(t.of(over)), { after: node });
        },
        receive_statement(node, declare) {
            if (node.children.some((c) => c.type === ":="))
                bindAll(node, named(field(node, "left")), [field(node, "right")], declare);
        },
        type_case(node, declare) {
            const alias = named(field(node.parent, "alias"))[0],
                types = node.childrenForFieldName("type");
            if (alias)
                declare.scope.bind(alias.text, {
                    start: node.startIndex,
                    scope: declare.scope,
                    value: (t) => (types.length === 1 ? t.type(types[0]) : null),
                });
        },
        type_switch_statement(node, declare) {
            for (const alias of named(field(node, "alias"))) declare.variable(alias);
        },
        field_declaration(node, declare) {
            // `struct_type` has those of a struct without a name.
            if (!/^type_(?:spec|alias)$/.test(node.parent.parent.parent.type)) return;
            const type = field(node, "type"),
                names = node.childrenForFieldName("name"),
                value = (t) => t.type(type);
            for (const name of names) declare.field(name.text, value);
            if (names.length) return;
            declare.parent(type, (t) => t.of(type));
            declare.field(type.text.replace(/^\*+/, "").replace(/\[.*$/s, "").split(".").at(-1), value);
        },
        type_elem(node, declare) {
            if (node.parent.type === "interface_type")
                for (const type of node.namedChildren) declare.parent(type, (t) => t.of(type));
        },
        ...always("type_spec type_alias", (node, declare) => {
            const type = field(node, "type");
            if (type.type !== "struct_type" && type.type !== "interface_type") declare.alias((t) => t.of(type));
        }),
        keyed_element(node, declare) {
            const key = node.namedChildren[0]?.namedChildren[0];
            // The keys of `map[Kind]string{Small: "s"}` are values and no fields.
            if (
                key?.type !== "identifier" ||
                /^(?:map|slice|array|implicit_length_array)_type$/.test(literalTypeNode(node.parent)?.type)
            )
                return;
            declare.label(key);
            declare.use(key, (t) =>
                t.key(t.instance(literalType(node.parent, t)), t.named(key.text, node.scope, key.startIndex), key.text),
            );
        },
    },

    terms: {
        call_expression(node, t) {
            const called = field(node, "function"),
                args = named(field(node, "arguments"));
            if (called.text === "new" || called.text === "make") return t.type(args[0]);
            if (called.text === "append") return t.of(args[0]);
            const typed = t.with(
                t.of(called),
                named(field(node, "type_arguments")).map((type) => t.of(type)),
            );
            return t.call(
                t.given(
                    typed,
                    args.map((arg) => t.of(arg)),
                ),
                args.length,
            );
        },
        unary_expression(node, t) {
            const value = t.of(field(node, "operand"));
            return field(node, "operator").text === "<-" ? t.item(value) : value;
        },
        ...always("pointer_type parenthesized_type parenthesized_expression", inner),
        ...always("type_elem type_constraint", (node, t) => t.first(node.namedChildren.map((type) => t.of(type)))),
        composite_literal: (node, t) => t.type(field(node, "type")),
        type_assertion_expression: (node, t) => t.type(field(node, "type")),
        // `First[User](users)` looks like the conversion to a generic type, and may be a call.
        type_conversion_expression: (node, t) => t.call(t.of(field(node, "type")), 1),
        ...always("slice_type array_type implicit_length_array_type", (node, t) =>
            t.with(t.literal("slice"), [t.of(field(node, "element"))]),
        ),
        map_type: (node, t) => t.with(t.literal("map"), [t.of(field(node, "key")), t.of(field(node, "value"))]),
        /** A loop over a channel gives its values where one over a map gives the keys. */
        channel_type(node, t) {
            const value = t.of(field(node, "value"));
            return t.with(t.literal(), [value, value]);
        },
        // Nothing is known about one with methods.
        interface_type: (node, t) => (node.namedChildren.length ? t.param("") : t.literal("any")),
        struct_type(node, t) {
            const own = [],
                embedded = [];
            for (const one of named(node.namedChildren[0])) {
                const type = field(one, "type");
                if (!type) continue;
                const names = one.childrenForFieldName("name"),
                    value = t.type(type);
                if (names.length) {
                    for (const name of names) own.push([name.text, value]);
                } else {
                    const embedName = type.text.replace(/^\*+/, "").replace(/\[.*$/s, "").split(".").at(-1);
                    own.push([embedName, value]);
                    embedded.push(value);
                }
            }
            const obj = t.object(own);
            return embedded.length ? t.any([obj, ...embedded]) : obj;
        },
        index_expression: (node, t) => t.item(t.of(field(node, "operand")), null, t.of(field(node, "index"))),
        slice_expression: (node, t) => t.of(field(node, "operand")),
        generic_type(node, t) {
            const type = field(node, "type"),
                types = named(field(node, "type_arguments")).map((one) => t.of(one));
            // A loop goes over it as over a channel.
            return t.with(t.of(type), type.text === "iter.Seq" ? [...types, ...types] : types);
        },
        parameter_list(node, t) {
            const types = node.namedChildren.flatMap((p) =>
                Array(Math.max(1, p.childrenForFieldName("name").length)).fill(field(p, "type")),
            );
            return types.length === 1 ? t.of(types[0]) : t.tuple(types.map((type) => t.of(type)));
        },
        ...always("func_literal function_type", (node, t) => t.signature(node.opens)),
        ...always("interpreted_string_literal raw_string_literal int_literal float_literal", (_node, t) => t.literal()),
    },

    /** A type satisfies an interface without naming it. */
    isStructural: true,
    replaces: () => "interface",

    /** Files of a package share their names. External `_test` packages do not see unexported names of the main package. */
    isVisible(from, to, index) {
        const fromPkg = index.file(from).packageName,
            toPkg = index.file(to).packageName;
        const isInPackage = Boolean(fromPkg && fromPkg === toPkg) || (!fromPkg && !toPkg);
        return isInPackage && go.seesMember(from, { path: to }) && posix.dirname(from) === posix.dirname(to);
    },
    seesMember: (from, { path }) => !path.endsWith("_test.go") || from.endsWith("_test.go"),

    packageName: (root) => child(child(root, "package_clause"), "package_identifier")?.text ?? null,
};
