/** How C++ names, types and calls things, beside what it shares with C. */
import { NO_CODE } from "../rewrites.js";
import { c, declaredType, declaredValue, functionIn, isConst, nameIn, specifier } from "./c.js";
import { isMacroMember } from "../breadth/cpp.js";
import { field, inner, named, positionOf, returnedIn } from "./nodes.js";
import { always, each, key, same } from "./outside.js";

const CLASSES = ["class_specifier", "struct_specifier", "union_specifier"];
const LITERALS = ["raw_string_literal", "user_defined_literal", "nullptr"];
const BLOCKS = ["for_range_loop", "catch_clause", "constexpr_if_statement"];
/** Nodes around the last name of a path, as in `a::b<T>`. */
const AROUND_NAME = new Set([
    "template_type",
    "template_function",
    "template_method",
    "dependent_name",
    "qualified_identifier",
]);

const CASTS = /^(?:static|dynamic|reinterpret|const|bit)_cast$/;
const KEEPS_VALUE = /^std::(?:move|forward|as_const|ref|cref)\b/;
const MAKES_STRING = /^(?:to_)?(string(?:_view)?)$/;
/** Calls that give a pointer or an optional, whose own members are not those of the value in it. */
const MAKES_HOLDER = /^(?:make_(?:unique|shared|optional)|(?:static|dynamic)_pointer_cast)$/;

const element = ({ args }) => args?.at(-1),
    size = () => ({ isOutside: true, name: "size_t" }),
    text = () => ({ isOutside: true, name: "char", pointers: 1, isConst: true });
/** What members of the standard types give, where these are not only passed on. */
const OUTSIDE_MEMBERS = {
    ...each("begin cbegin crbegin end find lock lower_bound rbegin upper_bound", same),
    ...each("first", key),
    at: element,
    back: element,
    front: element,
    second: element,
    top: element,
    value: element,
    value_or: element,
    c_str: text,
    count: size,
    empty: size,
    length: size,
    size,
};

/** In the body of a macro: a class with a parent, a call that is all of it, and the arguments of that. */
const PARENT = /\b(?:class|struct)\s+[\w#\s]+:\s*(?:(?:public|protected|private|virtual)\s+)*(\w+)\s*[{,]/;
const CALL = /^\s*(\w+)\s*\(([^]*)\)\s*;?\s*$/,
    ARGUMENT = /(?:[^,()]|\((?:[^()]|\([^()]*\))*\))+/g;

/** The path that a name is part of and what comes before it there: `a::b` for `C` in `a::b::C<T>`. */
function scopeBefore(node) {
    for (; AROUND_NAME.has(node.parent.type); node = node.parent) {
        if (node.parent.type !== "qualified_identifier") {
            if (node.fieldName === "arguments") return undefined;
            continue;
        }
        if (node.fieldName === "name") return field(node.parent, "scope");
        return node.parent.fieldName === "name" && node.parent.parent.type === "qualified_identifier"
            ? field(node.parent.parent, "scope")
            : undefined;
    }
    return undefined;
}

/** `C` in `a::b::C<T>`. */
function lastName(node) {
    while (AROUND_NAME.has(node?.type)) node = field(node, "name") ?? node.namedChildren[0];
    return node;
}

const BRACES = new RegExp(
    String.raw`^[ \t]*#[ \t]*(if|el|endif)|R"([^\s(]*)\([^]*?\)\2"|'[{}]'|${NO_CODE}|(\binline\s+)?\bnamespace\s+([\w:]*)\s*\{|[{}]`,
    "gm",
);

/**
 * The namespaces of a file by their braces, the inner ones first: `{ name, start, end }`. Each part of an `#if` starts
 * with the same open braces.
 */
function namespacesIn(source) {
    const found = [],
        conditions = [];
    let open = [];
    for (const { 0: token, 1: condition, 3: isInline, 4: name, index: start } of source.matchAll(BRACES)) {
        if (condition === "if") conditions.push([...open]);
        else if (condition === "el") open = [...(conditions.at(-1) ?? open)];
        else if (condition) conditions.pop();
        else if (token === "}") found.push({ ...open.pop(), end: start });
        else if (token === "{" || name !== undefined)
            open.push({
                start,
                name: [open.at(-1)?.name, isInline ? "" : name?.replaceAll("::", ".")].filter(Boolean).join("."),
            });
    }
    return [...found, ...open.reverse()];
}

/** The type arguments, but not how a type of the standard library compares or allocates what is in it. */
function typeArguments(node, t) {
    const [isContainer, isMap] =
        /^(?:(\w*map)|\w*set|vector|deque|list|unique_ptr)$/.exec(field(node, "name")?.text) ?? [];
    return named(field(node, "arguments"))
        .slice(0, isMap ? 2 : isContainer ? 1 : undefined)
        .map((part) => t.of(part));
}

function name(node, t) {
    const before = scopeBefore(node);
    if (before === undefined)
        return t.named(node.text, node.scope, node.startIndex, cpp.typeNames.has(node.type), t.callOf(node));
    if (/^(?:::\s*)?std\b/.test(before?.text))
        return t.literal(cpp.typeNames.has(node.type) ? node.text : MAKES_STRING.exec(node.text)?.[1]);
    return before ? t.get(t.of(before), node.text) : t.global(node.text);
}

/**
 * A path in a `using`, which has no syntax nodes that uses are read from, or one that is looked up from another scope.
 */
const path = (node, scope) => (t) => {
    const [first, ...rest] = node.text
        .replace(/<[^]*>|\s/g, "")
        .replace(/^::/, "")
        .split("::");
    return rest.reduce((of, part) => t.get(of, part), t.named(first, scope, node.startIndex, true));
};

/** The type parameters of the `template` lines above a definition. */
function declareTypeParameters(node, declare) {
    const templates = [];
    for (let above = node.parent; above?.type === "template_declaration"; above = above.parent)
        templates.unshift(above);
    for (const parameter of templates.flatMap((template) => named(field(template, "parameters")))) {
        if (/type_parameter_declaration$/.test(parameter.type))
            declare.typeParameter(
                field(parameter, "name") ?? parameter.namedChildren.find((child) => child.type === "type_identifier"),
            );
    }
}

/**
 * The class that `shop::Cart::add` or `Cart::Row` belongs to. The code there also sees the names of what is around
 * that.
 */
function declareHome(written, declare, options) {
    const { scope } = declare,
        home = [];
    for (let part = written; part?.type === "qualified_identifier"; part = field(part, "name"))
        if (field(part, "scope")) home.unshift(field(part, "scope"));
    if (home.length) declare.home((t) => t.of(lastName(home[0])), options);
    for (const { startIndex, endIndex } of scope.kind === "class" ? home : home.slice(1)) {
        declare.include(path({ text: written.text.slice(0, endIndex - written.startIndex), startIndex }, scope.parent));
    }
    return home;
}

function declareClass(node, declare) {
    if (!field(node, "body")) {
        c.declare.struct_specifier(node, declare);
        return;
    }
    declareTypeParameters(node, declare);
    declareHome(field(node, "name"), declare);
}

function declareMethod(node, declare) {
    declareTypeParameters(node, declare);
    if (declare.scope.parent.kind !== "class") return;
    const head = node.text.slice(0, (field(node, "body")?.startIndex ?? node.endIndex) - node.startIndex);
    if (/\b(?:virtual|override|final)\b/.test(head)) declare.virtual(nameIn(field(node, "declarator")).text);
}

/**
 * `SCENARIO(Shop, "opens") { … }` is a method of a class derived from `Shop`. The macro says which parent it has, and
 * else it is an argument.
 */
function declareMacroBody(name, args, declare) {
    declare.receiver((t) => {
        const types = args.map((arg) => t.of(arg));
        return t.first([t.call(t.given(t.of(name), types), types.length), ...types.map((type) => t.instance(type))]);
    });
}

/** `SCENARIO_FOR(Shop, opens) { … }` looks like a function without a type. */
const isMacroCall = (node) =>
    node?.type === "function_definition" &&
    !field(node, "type") &&
    nameIn(field(node, "declarator"))?.type === "identifier" &&
    node.parent.type !== "field_declaration_list";

/** The parameter that the body of a macro uses as the parent of a class, also through another macro. */
function parentIn(node, t) {
    const text = node.text.replace(/\\\r?\n|\/\*[^]*?\*\//g, " "),
        [, parent] = PARENT.exec(text) ?? [],
        [, name, args] = CALL.exec(text) ?? [];
    if (parent) return t.named(parent, node.scope, node.startIndex, true);
    const passed = (args?.match(ARGUMENT) ?? []).map((arg) =>
        /^\w+$/.test(arg.trim()) ? t.named(arg.trim(), node.scope, node.startIndex, true) : null,
    );
    return name
        ? t.call(t.given(t.named(name, node.scope, node.startIndex, false, true), passed), passed.length)
        : null;
}

/**
 * Whether an expression is a place in memory that others can still read. What only this expression has can be moved.
 */
const isPlace = ({ type, text }) =>
    /^(?:identifier|qualified_identifier|field_expression|subscript_expression)$/.test(type) ||
    (type === "pointer_expression" && text.startsWith("*"));
/** `{ 1, 2 }` is a new value of any type. */
const argumentIn = (node, t) =>
    node.type === "initializer_list" ? t.exactly(t.literal()) : t.referred(t.of(node), isPlace(node) ? "&" : "");

const isAuto = (type) => type?.type === "placeholder_type_specifier";

/** The type of a value, or with `auto` the value itself. `Wheel spare(size);` looks like a function. */
const valueOf = (node, declarator, value) => (t) =>
    isAuto(field(node, "type"))
        ? t.shaped(value(t), 0, isConst(node))
        : declaredValue(field(node, "type"), functionIn(declarator) ? null : declarator, t);

function declareValue(declarator, value, declare) {
    const introduced = nameIn(declarator);
    if (introduced?.type === "structured_binding_declarator")
        for (const part of introduced.namedChildren) declare.variable(part, (t) => t.at(value(t), positionOf(part)));
    else if (introduced?.type === "identifier") declare.variable(introduced, value, { isTyped: true });
}

/** An `auto` parameter of a lambda. An algorithm of the standard library passes the elements of what it gets first. */
function lambdaParameter(lambda, position, t) {
    const call = lambda.parent.parent,
        called = field(call, "function"),
        args = named(lambda.parent);
    if (lambda.parent.type !== "argument_list" || !called) return null;
    return /^std::/.test(called.text)
        ? t.item(t.of(args[0]), "pair")
        : t.parameter(t.of(called), args.indexOf(lambda), position);
}

const trailingType = (node) =>
    named(functionIn(field(node, "declarator"))).find((child) => child.type === "trailing_return_type")
        ?.namedChildren[0];

function argument(node, declare) {
    const declarator = field(node, "declarator"),
        type = field(node, "type"),
        { scope } = declare;
    if (isMacroCall(scope.node)) return;
    if (node.parent.parent?.type === "catch_clause") {
        declareValue(declarator, (t) => declaredValue(type, declarator, t), declare);
        return;
    }
    if (
        scope.node?.type !== "lambda_expression" ||
        !isAuto(type) ||
        node.parent.parent !== field(scope.node, "declarator")
    ) {
        c.declare.parameter_declaration(node, declare);
        return;
    }
    declare.parameter(nameIn(declarator), (t) => lambdaParameter(scope.node, named(node.parent).indexOf(node), t));
}

export const cpp = {
    ...c,
    scopes: {
        ...c.scopes,
        class_specifier: c.scopes.struct_specifier,
        declaration: (node) => (isMacroMember(node) ? null : c.scopes.declaration(node)),
        field_declaration: c.scopes.declaration,
        namespace_definition: "namespace",
        lambda_expression: "function",
        ...Object.fromEntries(BLOCKS.map((type) => [type, "block"])),
    },
    names: new Set([...c.names, "namespace_identifier"]),
    typeNames: new Set([...c.typeNames, "namespace_identifier"]),
    access: { field_expression: (node) => [field(node, "argument"), lastName(field(node, "field"))] },
    calls: { ...c.calls, new_expression: "type", field_initializer: 0 },
    carriers: {
        ...c.carriers,
        qualified_identifier: "name",
        template_type: "name",
        template_function: "name",
        template_method: "name",
        dependent_name: 0,
    },
    skip: new Set([
        ...c.skip,
        "using_declaration",
        "namespace_alias_definition",
        "destructor_name",
        "access_specifier",
        "raw_string_literal",
    ]),
    resultOf(node, t) {
        const type = field(node, "type"),
            declarator = field(node, "declarator"),
            written = node.type === "preproc_function_def" ? field(node, "value") : trailingType(node);
        return written
            ? t.of(written)
            : !type || isAuto(type)
              ? null
              : declaredType(type, declarator, t, functionIn(declarator));
    },
    isConst: (node) => isConst(functionIn(field(node, "declarator"))),
    returned: (node) => returnedIn(field(node, "body")),
    argumentsOf: (call) => (call.type === "field_initializer" ? named(call.namedChildren[1]) : c.argumentsOf(call)),
    namespaceOf: (node) =>
        node.children.some((child) => child.type === "inline")
            ? ""
            : field(node, "name")?.text.replace(/\s*::\s*/g, "."),
    namespacesIn,
    /** `a.b` sees its own names, those of `a` and those of no namespace. */
    visibleSpaces: (namespace) => {
        const parts = namespace ? namespace.split(".") : [];
        return [...parts.map((_part, i) => parts.slice(0, parts.length - i).join(".")), ""];
    },
    implicitSelf: true,
    hasNamedConstructors: true,
    choosesByTypes: true,
    given: (call, of, t) =>
        t.given(
            of,
            cpp.argumentsOf(call).map((node) => argumentIn(node, t)),
        ),
    converts: true,
    builtins: new Set([...c.builtins, "std"]), // Also where a file adds to `namespace std`.
    hasVirtual: true,
    outsideMembers: OUTSIDE_MEMBERS,

    declare: {
        ...c.declare,
        ...Object.fromEntries(CLASSES.map((type) => [type, declareClass])),
        function_definition(node, declare) {
            const declarator = field(node, "declarator"),
                written = nameIn(declarator);
            declareMethod(node, declare);
            if (isMacroCall(node))
                declareMacroBody(
                    written,
                    named(field(functionIn(declarator), "parameters")).map((parameter) => field(parameter, "type")),
                    declare,
                );
            for (const part of declareHome(written, declare, { from: written })) declare.label(lastName(part));
        },
        compound_statement(node, declare) {
            const before = declare.scope.parent.isSpace ? node.previousNamedSibling : null,
                call = before?.type === "expression_statement" ? before.namedChildren[0] : null;
            if (call?.type === "call_expression")
                declareMacroBody(field(call, "function"), c.argumentsOf(call), declare);
        },
        declaration(node, declare) {
            if (isMacroMember(node)) {
                const name = nameIn(field(node, "declarator"));
                declare.label(name);
                declare.useInText(name, 0, name.text, true);
                return;
            }
            const isVariable = declare.scope.node !== node;
            if (!isVariable) {
                declareMethod(node, declare);
                return;
            }
            for (const declarator of node.childrenForFieldName("declarator")) {
                declareValue(
                    declarator,
                    valueOf(node, declarator, (t) => t.of(field(declarator, "value") ?? field(node, "value"))),
                    declare,
                );
            }
        },
        field_declaration(node, declare) {
            if (declare.scope.node === node) declareMethod(node, declare);
            else c.declare.field_declaration(node, declare);
        },
        ...always("optional_parameter_declaration parameter_declaration", argument),
        variadic_parameter_declaration: (node, declare) => {
            declare.variable(nameIn(field(node, "declarator")));
            declare.scope.hasRest = true;
        },
        for_range_loop(node, declare) {
            const declarator = field(node, "declarator");
            declareValue(
                declarator,
                valueOf(node, declarator, (t) => t.item(t.of(field(node, "right")), "pair")),
                declare,
            );
        },
        lambda_capture_initializer: (node, declare) =>
            declare.variable(field(node, "left"), (t) => t.of(field(node, "right"))),
        type_parameter_declaration: (node, declare) => {
            for (const child of node.namedChildren) if (child.type === "type_identifier") declare.label(child);
        },
        optional_type_parameter_declaration: (node, declare) => declare.label(field(node, "name")),
        base_class_clause(node, declare) {
            for (const type of node.namedChildren)
                if (/identifier$|_type$/.test(type.type)) declare.parent(type, (t) => t.of(type));
        },
        field_initializer(node, declare) {
            const member = lastName(node.namedChildren[0]);
            declare.use(member, (t) => t.named(member.text, member.scope, member.startIndex, false, node));
        },
        qualified_identifier(node, declare) {
            const last = lastName(node);
            if (node.fieldName === "name" || !cpp.names.has(last.type)) return;
            declare.label(last);
            // A local variable can have the same name.
            if (node.fieldName !== "declarator") declare.use(last, (t) => t.of(last));
        },
        alias_declaration(node, declare) {
            declare.variable(field(node, "name"), (t) => t.of(field(node, "type")));
        },
        using_declaration(node, declare) {
            const { scope } = declare,
                target = node.namedChildren.at(-1);
            if (node.children.some((child) => child.type === "namespace"))
                declare.star(path(target, scope.parent ?? scope));
            else if (scope.kind !== "class") declare.imported(target.text.split("::").at(-1), path(target, scope));
        },
        namespace_alias_definition: (node, declare) =>
            declare.imported(field(node, "name").text, path(node.namedChildren[1], declare.scope)),
    },

    terms: {
        ...c.terms,
        ...Object.fromEntries(LITERALS.map((type) => [type, (_node, t) => t.literal()])),
        ...always("identifier type_identifier field_identifier namespace_identifier", name),
        ...always("qualified_identifier dependent_type", (node, t) =>
            t.of(field(node, "name") ?? node.namedChildren[0]),
        ),
        ...always("template_type template_function", (node, t) =>
            t.with(t.of(field(node, "name")), typeArguments(node, t)),
        ),
        class_specifier: specifier,
        preproc_arg: parentIn,
        ...always("decltype dependent_name", inner),
        this: (node, t) => t.shaped(t.self(node.scope), 1),
        new_expression: (node, t) => t.shaped(t.exactly(t.of(field(node, "type"))), 1),
        lambda_expression: (node, t) => t.signature(node.opens),
        field_expression(node, t) {
            const of = t.of(field(node, "argument")),
                member = field(node, "field"),
                last = lastName(member),
                { text } = last;
            if (member.type === "qualified_identifier") return t.of(last); // `user.Base::save()`
            const value =
                node.children[1].type === "->" ? t.first([t.get(of, text), t.get(t.item(of), text)]) : t.get(of, text);
            return t.with(value, typeArguments(member, t));
        },
        call_expression(node, t) {
            const called = field(node, "function"),
                args = c.argumentsOf(node),
                last = lastName(called);
            const [type] = last?.parent.type === "template_function" ? named(field(last.parent, "arguments")) : [];
            if (type && CASTS.test(last.text)) return t.type(type);
            if (type && MAKES_HOLDER.test(last.text)) return t.with(t.literal(), [t.of(type)]);
            if (args.length === 1 && KEEPS_VALUE.test(called.text)) return t.of(args[0]);
            return t.call(t.calledWith(t.of(called), node), args.length);
        },
    },
};
