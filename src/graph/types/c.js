/** How C names, types and calls things. `cpp.js` adds the rest of C++. */
import { hiddenMacros } from "../rewrites.js";
import { field, inner, named } from "./nodes.js";
import { always } from "./outside.js";

const LITERALS = { char_literal: "char", true: "bool", false: "bool", null: undefined, sizeof_expression: "size_t" };
const BLOCKS = ["compound_statement", "for_statement", "while_statement", "switch_statement", "case_statement"];
const NAME =
    /^(?:(?:field_|type_|qualified_)?identifier|operator_name|operator_cast|destructor_name|template_function|structured_binding_declarator)$/;
const TOKENS =
    /"(?:\\[^]|[^"\\])*"|'(?:\\.|[^'\\])+'|\/\*[^]*?\*\/|\/\/.*|(?:\.|->|#)\s*\w+|\b\d\w*|([A-Za-z_]\w*)(\s*\()?/g;

const hasBody = (type) => /_specifier$/.test(type?.type) && Boolean(field(type, "body"));

/** From `*(*run)(int)` over `(*run)(int)` and `*run` to `run`. */
function declarators(declarator) {
    const parts = [];
    for (
        let part = declarator;
        part;
        part = field(part, "declarator") ?? named(part).find((child) => /(?:declarator|identifier)$/.test(child.type))
    ) {
        parts.push(part);
        if (NAME.test(part.type)) break;
    }
    return parts;
}

/** The node of the name that a declarator introduces. */
export const nameIn = (declarator) => declarators(declarator).find((part) => NAME.test(part.type)) ?? null;

/** The type of a number, as `1.5f` and `3UL` say it. */
function typeOfNumber(text) {
    if ((/^0x/i.test(text) ? /p/i : /[.e]/i).test(text)) return /f$/i.test(text) ? "float" : "double";
    const [suffix] = /[ul]*$/i.exec(text),
        size = "long ".repeat(suffix.replace(/u/i, "").length).trim() || "int";
    return /u/i.test(suffix) ? `unsigned ${size}` : size;
}

/** The declarator with the parameters of a function or a lambda, but not of a pointer to a function. */
export const functionIn = (declarator) =>
    declarators(declarator).find(
        ({ type }, i, parts) =>
            type === "abstract_function_declarator" ||
            (type === "function_declarator" && NAME.test(parts[i + 1]?.type)),
    ) ?? null;

/** In a function, `Wheel spare(size);` declares a variable. */
const isFunction = (node) =>
    node.type === "function_definition" ||
    (node.parent.type !== "compound_statement" && Boolean(functionIn(field(node, "declarator"))));

/** The definition of a type also covers the `typedef` or the variables that it is written in. */
function definitionOf(node) {
    while (/^(?:template_declaration|type_definition|declaration|field_declaration)$/.test(node.parent?.type))
        node = node.parent;
    return node;
}

/** The first name of a `typedef` is that of its definition. */
function nameOf(node) {
    if (/_specifier$/.test(node.type))
        return field(node, "name") ?? (node.parent.type === "type_definition" ? nameOf(node.parent) : null);
    return nameIn(field(node, "declarator"));
}

/**
 * `struct stat` names a type and never the function `stat`. The members of a struct without a name belong to the one
 * around it.
 */
export function specifier(node, t) {
    const name = field(node, "name"),
        named = hasBody(node) ? null : t.of(name);
    if (!hasBody(node)) return named === null ? null : t.first([t.literal(name.text), named], { isType: true });
    return nameOf(node) ? t.definition(node) : t.class(node.scope);
}

export const isConst = (node) => named(node).some(({ type, text }) => type === "type_qualifier" && text === "const");

/** The type of a declared name, or of what the function `called` returns. `Item items[2]` is a list of items. */
export function declaredType(type, declarator, t, called) {
    let of = t.shaped(t.of(type), 0, isConst(type.parent));
    for (const part of declarators(declarator)) {
        if (part === called) break;
        if (/pointer_declarator$/.test(part.type)) of = t.shaped(of, 1);
        else if (/array_declarator$/.test(part.type)) of = t.with(t.literal(), [of]);
        else if (/function_declarator$/.test(part.type))
            of = t.function(
                named(field(part, "parameters")).map((node) => t.of(field(node, "type"))),
                t.instance(of),
            );
    }
    return of;
}

/** A value of a declared type. Without a pointer or a reference it is of no subtype. */
export function declaredValue(type, declarator, t) {
    const of = declaredType(type, declarator, t),
        part = declarators(declarator).find((one) => /^(?:abstract_)?(?:pointer|reference)_declarator$/.test(one.type));
    return part ? t.referred(t.instance(of), /^&{0,2}/.exec(part.text)[0]) : t.exactly(of);
}

/** The body of a macro is plain text to the parser. Its parameters can stand for types. */
function declareMacro(node, declare) {
    const body = field(node, "value"),
        names = field(node, "parameters"),
        parameters = new Set(named(names).map((name) => name.text));
    declare.label(field(node, "name"));
    for (const name of named(names)) {
        declare.typeParameter(name);
        declare.parameter(null, (t) => t.param(name.text));
    }
    if (names?.text.includes("...")) declare.scope.hasRest = true;
    for (const { index, 1: name, 2: isCall } of body?.text.matchAll(TOKENS) ?? []) {
        if (name && !parameters.has(name)) declare.useInText(body, index, name, Boolean(isCall));
    }
}

function declareVariables(node, declare) {
    const type = field(node, "type");
    for (const declarator of node.childrenForFieldName("declarator"))
        declare.variable(nameIn(declarator), (t) => declaredValue(type, declarator, t), { isTyped: true });
}

export const c = {
    scopes: {
        function_definition: "function",
        preproc_function_def: "function",
        declaration: (node) => (isFunction(node) ? "function" : null),
        ...always("struct_specifier union_specifier enum_specifier", (node) =>
            hasBody(node) && nameOf(node) ? "class" : null,
        ),
        type_definition: (node) => (!hasBody(field(node, "type")) ? "class" : null),
        ...Object.fromEntries(BLOCKS.map((type) => [type, "block"])),
    },
    names: new Set(["identifier", "type_identifier"]),
    typeNames: new Set(["type_identifier"]),
    access: { field_expression: ["argument", "field"] },
    calls: { call_expression: "function" },
    carriers: { parenthesized_expression: 0 },
    skip: new Set([
        "string_literal",
        "attribute_specifier",
        "attribute_declaration",
        "ms_declspec_modifier",
        "preproc_call",
        "statement_identifier",
    ]),
    builtins: new Set(["NULL", "bool", "true", "false"]),
    isGlobal: new Set(["preproc_def", "preproc_function_def"]),
    definitionOf,
    nameOf,
    isType: (node) =>
        node.fieldName === "type" &&
        /^(?:optional_)?parameter_declaration$|^function_definition$/.test(node.parent.type),
    resultOf: (node) => field(node, "type"),
    argumentsOf: (call) => named(field(call, "arguments")),
    visibleSpaces: () => [""],
    hidden: hiddenMacros,
    headers: /\.(?:h|hh|hpp|hxx|h\+\+|inl|ipp|tpp|cuh)$/i,

    declare: {
        preproc_include(node, declare) {
            const path = field(node, "path");
            if (/^(?:string_literal|system_lib_string)$/.test(path?.type)) declare.includeFile(path.text);
        },
        ...always("preproc_def preproc_function_def", declareMacro),
        preproc_ifdef(node, declare) {
            const [name, first] = node.namedChildren;
            // The guard of a header.
            if (first?.type === "preproc_def" && field(first, "name").text === name.text) declare.label(name);
        },
        struct_specifier(node, declare) {
            const isForward =
                    node.fieldName !== "type" ||
                    (node.parent.type === "field_declaration" && !field(node.parent, "declarator")),
                name = field(node, "name");
            if (hasBody(node) || name?.type !== "type_identifier") return;
            declare.label(name);
            if (isForward)
                // A class can have its body elsewhere: `class Window::Impl { … }`.
                declare.field(name.text, () => null);
            else declare.use(name, (t) => specifier(node, t));
        },
        declaration: (node, declare) => {
            if (!isFunction(node)) declareVariables(node, declare);
        },
        parameter_declaration(node, declare) {
            const declarator = field(node, "declarator"),
                name = nameIn(declarator),
                type = field(node, "type");
            const isOwn = node.parent.parent === functionIn(field(declare.scope.node, "declarator"));
            if (!isOwn) {
                if (name) declare.label(name);
            } else if (declarator || type.text !== "void")
                declare.parameter(name, (t) => declaredValue(type, declarator, t), {
                    isOptional: Boolean(field(node, "default_value")),
                });
        },
        parameter_list(node, declare) {
            if (node.parent === functionIn(field(declare.scope.node, "declarator")) && /\.\.\.\s*\)$/.test(node.text))
                declare.scope.hasRest = true;
        },
        field_declaration(node, declare) {
            const type = field(node, "type");
            for (const declarator of node.childrenForFieldName("declarator"))
                declare.field(nameIn(declarator).text, (t) => declaredValue(type, declarator, t));
        },
        type_definition(node, declare) {
            const type = field(node, "type"),
                own = hasBody(type) ? nameOf(type) : nameOf(node);
            for (const declarator of node.childrenForFieldName("declarator")) {
                const name = nameIn(declarator);
                if (!name) continue;
                if (name.text !== own?.text) declare.variable(name, (t) => declaredType(type, declarator, t));
                else if (!hasBody(type)) declare.alias((t) => declaredType(type, declarator, t));
                declare.label(name);
            }
        },
        enumerator: (node, declare) => declare.label(field(node, "name")),
    },

    terms: {
        ...always("string_literal concatenated_string", (_node, t) => t.shaped(t.literal("char"), 1, true)),
        ...Object.fromEntries(
            Object.entries(LITERALS).map(([literal, type]) => [literal, (_node, t) => t.literal(type)]),
        ),
        ...always("primitive_type sized_type_specifier", (node, t) => t.literal(node.text)),
        ...always("struct_specifier union_specifier enum_specifier", specifier),
        number_literal: (node, t) => t.literal(typeOfNumber(node.text)),
        parenthesized_expression: inner,
        call_expression: (node, t) => t.call(t.of(field(node, "function")), c.argumentsOf(node).length),
        type_descriptor: (node, t) => declaredType(field(node, "type"), field(node, "declarator"), t),
        cast_expression: (node, t) => t.type(field(node, "type")),
        compound_literal_expression: (node, t) => t.exactly(t.of(field(node, "type"))),
        pointer_expression(node, t) {
            const of = t.of(field(node, "argument"));
            return node.children[0].type === "*" ? t.first([t.shaped(of, -1), t.item(of)]) : t.shaped(of, 1);
        },
        subscript_expression(node, t) {
            const of = t.of(field(node, "argument"));
            return t.first([t.item(of), t.shaped(of, -1), of]);
        },
        assignment_expression: (node, t) => t.of(field(node, "left")),
        conditional_expression: (node, t) =>
            t.any([t.of(field(node, "consequence")), t.of(field(node, "alternative"))]),
        comma_expression: (node, t) => t.of(field(node, "right")),
    },
};
