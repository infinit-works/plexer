/** How Python names, types and calls things. */
import { field, named } from "./nodes.js";

const SEQUENCES = new Set(["pattern_list", "tuple_pattern", "list_pattern", "tuple", "list", "expression_list"]);
const PARTS_OF_TYPES = new Set(["subscript", "generic_type", "attribute", "type_parameter", "tuple", "list", "binary_operator", "union_type"]);
/** Types of the language that have the members of their first argument. */
const WRAPPERS = /(?:^|\.)(?:Annotated|ClassVar|Final|NotRequired|Optional|Required|Type|type)$/;
const DOTTED_NAME = /[A-Za-z_][\w.]*/g;
const TYPE_NAME = /(?:^|\.)_*[A-Z]\w*[a-z]\w*$/;

/** The text of a dotted name. It can continue on the next line after a backslash. */
const dottedText = (node) => node?.text.replace(/[\\\s]+/g, "");
export const moduleOf = (node) => dottedText(field(node, "module_name") ?? named(node).find(({ type }) => type === "dotted_name"));

/** `a` and `b as c` in an import, with the name that the file uses. */
export function* namesIn(node) {
    const source = field(node, "module_name");
    for (const one of node.namedChildren) {
        if (one === source || one.type === "wildcard_import") continue;
        const name = dottedText(field(one, "name") ?? one), alias = field(one, "alias")?.text;
        yield { name, alias, local: alias ?? name };
    }
}

/** The names that an import adds to the file, each with what it stands for. */
export function* importsOf(node) {
    for (const { name, alias, local } of namesIn(node)) {
        if (node.type === "import_from_statement") yield [local, { name, specifier: moduleOf(node) }];
        else yield [alias ?? name.split(".")[0], { specifier: alias ? name : name.split(".")[0], isNamespace: true }];
    }
}

/** Two functions can each import something else by the same name. The file only knows the last one. */
function declareImport(node, declare) {
    if (declare.scope.enclosingFunction.kind !== "function") return;
    for (const [local, { name, specifier }] of importsOf(node)) {
        const known = declare.collector.imports.get(local);
        if (known?.specifier !== specifier || known.name !== name || declare.scope.names.has(local)) declare.imported(local, (t) => (name ? t.get(t.module(specifier), name) : t.module(specifier)), { after: node });
    }
}

/** Whether an expression stands for a type: in an annotation, among the parents of a class, or by the case of its name. */
function isTypeExpression(node) {
    let top = node;
    while (PARTS_OF_TYPES.has(top.parent.type)) top = top.parent;
    return top.parent.type === "type" || top.parent.fieldName === "superclasses";
}

/** The type that a string names: `"Request"` or `"werkzeug.Request | None"`. */
function quotedType(node, t) {
    const names = node.text.replace(/^\w*['"]+|['"]+$/g, "").split("|").map((part) => part.trim());
    if (!names.every((name) => /^[\w.]+$/.test(name))) return null;
    return t.any(names.filter((name) => name !== "None").map((name) => dotted(name, node, t)));
}

/** The name in `type Pairs[T] = list[tuple[T, T]]`. */
export function typeAliasName(node) {
    let name = node.childForFieldName("left") ?? node.namedChildren[0];
    while (name.type !== "identifier") name = name.namedChildren[0];
    return name;
}

function dotted(name, node, t) {
    const [first, ...members] = name.split(".");
    return members.reduce((of, member) => t.get(of, member), t.named(first, node.scope, node.startIndex));
}

const typeOf = (node, t) => (node?.type === "string" ? t.instance(quotedType(node, t)) : t.type(node));

/** Binds each name on the left of `=`, `for` or `as` to its part of the value. */
function bind(target, value, declare, { isTyped = false, after = null } = {}) {
    if (!target) return;
    if (target.type === "identifier") declare.variable(target, value, { isTyped, after });
    else if (SEQUENCES.has(target.type)) named(target).forEach((part, i) => bind(part, (t) => t.at(value(t), i), declare, { after }));
    else if (target.type === "list_splat_pattern") bind(target.namedChildren[0], () => null, declare);
    else if (target.type === "as_pattern_target" || target.type === "parenthesized_expression") bind(target.namedChildren[0], value, declare);
    else if (target.type === "attribute" && /^(?:self|cls)$/.test(target.childForFieldName("object").text)) declare.field(target.childForFieldName("attribute").text, value);
}

/** What the first parameter of a method is: the instance, the class for a class method, nothing special for a static one. */
function receiver(method) {
    const { parent } = method, marks = parent.type === "decorated_definition" ? named(parent).filter((c) => c.type === "decorator").map((c) => c.text) : [];
    if (marks.some((mark) => mark.startsWith("@staticmethod"))) return null;
    const isOfClass = marks.some((mark) => mark.startsWith("@classmethod")) || /^__(?:new|init_subclass|class_getitem)__$/.test(method.childForFieldName("name").text);
    return isOfClass ? (t) => t.class(method.opens, true) : (t) => t.self(method.opens);
}

function declareParameter(node, declare) {
    const { scope } = declare, isMany = /splat/.test(node.type) || /splat/.test(node.namedChildren[0]?.type);
    let name = node.childForFieldName("name") ?? (node.type === "identifier" ? node : node.namedChildren[0]);
    if (name?.type !== "identifier") name = name?.namedChildren[0];
    if (name?.type !== "identifier") return;
    const isFirst = scope.node.type === "function_definition" && scope.parent.kind === "class" && node.parent.namedChildren[0] === node && !isMany;
    const instance = isFirst ? receiver(scope.node) : null;
    if (instance) { declare.variable(name, instance, { isTyped: true }); return; }
    const type = node.childForFieldName("type"), value = node.childForFieldName("value"), one = (t) => (type ? typeOf(type, t) : t.of(value));
    declare.parameter(name, isMany ? (t) => t.with(t.literal(), [one(t)]) : one);
}

/** The values after `return`, not those of functions inside. */
function returnedValues(node) {
    if (node.type === "lambda") return [node.childForFieldName("body")];
    const values = [], pending = [...named(node.childForFieldName("body"))];
    for (const child of pending) {
        if (child.type === "yield") return [];
        if (child.type === "return_statement") { if (child.namedChildren[0]) values.push(child.namedChildren[0]); }
        else if (!/^(?:function|class)_definition$|^lambda$/.test(child.type)) pending.push(...child.namedChildren);
    }
    return values;
}

const either = (node, t) => t.any(node.namedChildren.map((part) => t.of(part)));
const collection = (value) => (node, t) => t.with(t.literal(), [t.of(value(node))]);
const inner = (node, t) => t.of(node.namedChildren[0]);

export const python = {
    scopes: { class_definition: "class", type_alias_statement: "class", function_definition: "function", lambda: "function" },
    names: new Set(["identifier"]),
    access: { attribute: ["object", "attribute"] },
    calls: { call: "function" },
    carriers: { subscript: "value" },
    skip: new Set(["import_statement", "import_from_statement", "future_import_statement"]),
    builtins: new Set(["object", "str", "bytes", "int", "float", "bool", "len", "isinstance", "getattr", "hasattr", "print", "range", "Exception", "ValueError", "TypeError"]),
    sharesNames: true,
    seesClassBody: true,
    isType: (node) => node.type === "type",
    sourceOf: (node) => (node.type === "decorated_definition" ? node.childForFieldName("definition") : null),
    resultOf: (node) => node.childForFieldName("return_type"),
    nameOf: (node) => (node.type === "type_alias_statement" ? typeAliasName(node) : node.childForFieldName("name")),
    returned: returnedValues,
    submodule: (specifier, name) => (specifier.endsWith(".") ? `${specifier}${name}` : `${specifier}.${name}`),

    declare: {
        import_statement: declareImport,
        import_from_statement: declareImport,
        class_definition(node, declare) {
            for (const parent of named(node.childForFieldName("superclasses"))) {
                if (parent.type === "keyword_argument") continue;
                declare.parent(parent, (t) => t.of(parent));
                const of = parent.type === "subscript" ? parent.childForFieldName("value").text : "";
                if (/(?:^|\.)(?:Generic|Protocol)$/.test(of)) declare.typeParameters(parent.childrenForFieldName("subscript").map((name) => name.text));
            }
        },
        type_parameter(node, declare) {
            if (node.fieldName !== "type_parameters") return;
            for (const { namedChildren: [parameter] } of node.namedChildren) {
                const [name, bound] = parameter.type === "constrained_type" ? parameter.namedChildren.map((type) => type.namedChildren[0]) : [parameter];
                declare.typeParameter(name, (t) => t.of(bound));
            }
        },
        parameters(node, declare) { for (const parameter of node.namedChildren) declareParameter(parameter, declare); },
        lambda_parameters(node, declare) { for (const parameter of node.namedChildren) declareParameter(parameter, declare); },
        assignment(node, declare) {
            const type = node.childForFieldName("type"), right = node.childForFieldName("right");
            bind(node.childForFieldName("left"), type ? (t) => typeOf(type, t) : (t) => t.of(right), declare, { isTyped: Boolean(type), after: node });
        },
        named_expression: (node, declare) => declare.variable(node.childForFieldName("name"), (t) => t.of(node.childForFieldName("value"))),
        for_statement: (node, declare) => bind(node.childForFieldName("left"), (t) => t.item(t.of(node.childForFieldName("right"))), declare),
        for_in_clause: (node, declare) => bind(node.childForFieldName("left"), (t) => t.item(t.of(node.childForFieldName("right"))), declare),
        as_pattern(node, declare) {
            const isException = node.parent.type === "except_clause", [value] = node.namedChildren;
            bind(node.childForFieldName("alias"), (t) => (isException ? t.type(value.type === "tuple" ? null : value) : t.of(value)), declare);
        },
        type_alias_statement(node, declare) {
            const right = node.childForFieldName("right");
            declare.typeParameters(named(node.childForFieldName("left").namedChildren[0].namedChildren[1]).map((type) => type.text));
            declare.alias((t) => t.of(right));
        },
        global_statement(node, declare) { for (const name of node.namedChildren) declare.outer(name); },
        keyword_argument: (node, declare) => declare.label(node.childForFieldName("name")),
        string(node, declare) {
            if (!isTypeExpression(node)) return;
            for (const [name] of node.text.replace(/^\w*['"]/, "").matchAll(DOTTED_NAME)) declare.use(node, (t) => dotted(name, node, t));
        },
    },

    terms: {
        call(node, t) {
            const called = node.childForFieldName("function"), args = named(node.childForFieldName("arguments"));
            if (called.text === "super") return t.super(node.scope);
            if (/(?:^|\.)cast$/.test(called.text) && args.length === 2) return typeOf(args[0], t);
            if (/(?:^|\.)TypeVar$/.test(called.text)) {
                const bound = args.find((arg) => arg.childForFieldName("name")?.text === "bound")?.childForFieldName("value");
                return t.param(args[0].text.slice(1, -1), bound?.type === "string" ? quotedType(bound, t) : t.of(bound));
            }
            return t.call(t.of(called), args.length);
        },
        type: (node, t) => (/^(?:\w+\.)?Self$/.test(node.text) ? t.self(node.scope) : inner(node, t)),
        subscript(node, t) {
            const of = node.childForFieldName("value");
            if (!isTypeExpression(node) && !TYPE_NAME.test(of.text)) return t.item(t.of(of));
            const args = node.childrenForFieldName("subscript");
            return WRAPPERS.test(of.text) ? t.of(args[0].type === "tuple" ? args[0].namedChildren[0] : args[0]) : t.with(t.of(of), args.flatMap((arg) => (arg.type === "tuple" ? arg.namedChildren : [arg])).map((arg) => t.of(arg)));
        },
        generic_type(node, t) {
            const [of, args] = node.namedChildren;
            return WRAPPERS.test(of.text) ? t.of(args.namedChildren[0]) : t.with(t.of(of), named(args).map((arg) => t.of(arg)));
        },
        parenthesized_expression: inner,
        await: inner,
        named_expression: (node, t) => t.of(node.childForFieldName("value")),
        conditional_expression: (node, t) => t.any([t.of(node.namedChildren[0]), t.of(node.namedChildren[2])]),
        boolean_operator: either,
        binary_operator: either,
        union_type: either,
        lambda: (node, t) => t.signature(node.opens),
        list: collection((node) => node.namedChildren[0]),
        set: collection((node) => node.namedChildren[0]),
        list_comprehension: collection((node) => node.childForFieldName("body")),
        set_comprehension: collection((node) => node.childForFieldName("body")),
        generator_expression: collection((node) => node.childForFieldName("body")),
        dictionary: collection((node) => node.namedChildren[0]?.childForFieldName("value")),
        dictionary_comprehension: collection((node) => node.childForFieldName("body")?.childForFieldName("value")),
        tuple: (node, t) => t.tuple(node.namedChildren.map((part) => t.of(part))),
        expression_list: (node, t) => t.tuple(node.namedChildren.map((part) => t.of(part))),
        string: (node, t) => (isTypeExpression(node) ? quotedType(node, t) : t.literal()),
        integer: (_node, t) => t.literal(),
        float: (_node, t) => t.literal(),
        true: (_node, t) => t.literal(),
        false: (_node, t) => t.literal(),
    },
};
