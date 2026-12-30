/** How Python names, types and calls things. */
import { field, inner, named, part, returnedIn } from "./nodes.js";
import { always, COMMON_MEMBERS, each, element } from "./outside.js";

const SEQUENCES = new Set(["pattern_list", "tuple_pattern", "list_pattern", "tuple", "list", "expression_list"]);
const PARTS_OF_TYPES = new Set([
    "subscript",
    "generic_type",
    "attribute",
    "type_parameter",
    "tuple",
    "list",
    "binary_operator",
    "union_type",
]);
/** Types of the language that have the members of their first argument. */
const WRAPPERS = /(?:^|\.)(?:Annotated|ClassVar|Final|NotRequired|Optional|Required|Type|type)$/;
/** What a generator takes and returns says nothing about its elements. */
const GENERATOR = /(?:^|\.)(?:Async)?Generator$/;
const WITH_ARGUMENTS = /([\w.]*)\[([^[\]]*)\]/;
const DOTTED_NAME = /[A-Za-z_][\w.]*/g;
const TYPE_NAME = /(?:^|\.)_*[A-Z]\w*[a-z]\w*$/;

/** The text of a dotted name. It can continue on the next line after a backslash. */
const dottedText = (node) => node?.text.replace(/[\\\s]+/g, "");
export const moduleOf = (node) =>
    dottedText(field(node, "module_name") ?? named(node).find(({ type }) => type === "dotted_name"));

/** The text of a string without its quotes, or null when a part of it is computed. */
export const stringIn = (node) =>
    node?.type === "string" && !node.namedChildren.some(({ type }) => type === "interpolation")
        ? node.namedChildren
              .filter(({ type }) => type === "string_content")
              .map(({ text }) => text)
              .join("")
              .trim()
        : null;

/** `import_module("..db", package="app.web")` names `app.db`. */
function fromPackage(specifier, args) {
    const option = args.find((one) => one.type === "keyword_argument" && field(one, "name").text === "package");
    const from = stringIn(option ? field(option, "value") : args[1])
            ?.split(".")
            .filter(Boolean),
        up = /^\.+/.exec(specifier)?.[0].length - 1;
    return from && up <= from.length
        ? [...from.slice(0, from.length - up), specifier.slice(up + 1)].filter(Boolean).join(".") || specifier
        : specifier;
}

/**
 * The call `import_module(site)` or `__import__(site)`, with the text of the argument and the module that it names.
 * Both are null when it is computed. `resolve` gives the module for the start of such a text.
 */
export function loadOf(call) {
    const called = field(call, "function"),
        loader = (field(called, "attribute") ?? called).text,
        args = named(field(call, "arguments"));
    if ((loader !== "import_module" && (loader !== "__import__" || called.type !== "identifier")) || !args.length)
        return null;
    const site = args[0].type === "keyword_argument" ? field(args[0], "value") : args[0],
        rawRef = stringIn(site);
    const resolve = (text) => (loader === "import_module" && text?.startsWith(".") ? fromPackage(text, args) : text);
    return { loader, site, rawRef, target: resolve(rawRef), resolve };
}

/** `a` and `b as c` in an import, with the name that the file uses. */
export function* namesIn(node) {
    const source = field(node, "module_name");
    for (const one of node.namedChildren) {
        if (one === source || one.type === "wildcard_import") continue;
        const name = dottedText(field(one, "name") ?? one),
            alias = field(one, "alias")?.text;
        yield { name, alias, local: alias ?? name };
    }
}

/** The names that an import adds to the file, each with what it stands for. */
function* importsOf(node) {
    for (const { name, alias, local } of namesIn(node)) {
        if (node.type === "import_from_statement") yield [local, { name, specifier: moduleOf(node) }];
        else yield [alias ?? name.split(".")[0], { specifier: alias ? name : name.split(".")[0], isNamespace: true }];
    }
}

/**
 * Adds the names of an import to those of a file or a function, as lists. After `try: from .fast import pack` and
 * `except ImportError: from .slow import pack`, the name can mean both. In one block, the last one counts.
 */
export function addImports(node, all) {
    const { startIndex, endIndex } = node.parent,
        isInside = ({ place }) => startIndex <= place.startIndex && place.endIndex <= endIndex;
    for (const [local, imported] of importsOf(node)) {
        const others = (all.get(local) ?? []).filter(
            (known) => !isInside(known) && (known.specifier !== imported.specifier || known.name !== imported.name),
        );
        all.set(local, [...others, { ...imported, place: node }]);
    }
}

/** An import in a function or a class is only for the code there. */
function declareImport(node, declare) {
    const scope = declare.scope.enclosingFunction,
        all = (scope.imports ??= new Map());
    if (scope.isSpace) return;
    addImports(node, all);
    const valueOf = ({ name, specifier }, t) => (name ? t.get(t.module(specifier), name) : t.module(specifier));
    for (const [local, own] of importsOf(node)) {
        const known = all.get(local);
        declare.imported(local, (t) => t.any(known.map((one) => valueOf(one, t))), { after: node });
        if (known.length > 1)
            declare.imported(local, (t) => valueOf(own, t), { after: node, end: node.parent.endIndex });
    }
}

const isAlias = (assignment) => /(?:^|\.)TypeAlias$/.test(field(assignment, "type")?.text);
const BARE_TYPE_WRAPPERS = /(?:^|\.)(?:Final|ClassVar|TypeAlias)$/;
const TYPING_GENERICS =
    /(?:^|\.)(?:Annotated|AsyncGenerator|AsyncIterable|AsyncIterator|Awaitable|Callable|ClassVar|Collection|Coroutine|Dict|Final|FrozenSet|Generator|Iterable|Iterator|List|Literal|Mapping|MutableMapping|MutableSequence|MutableSet|NotRequired|Optional|Required|Sequence|Set|Tuple|Type|TypeGuard|TypeIs|Union)$/;

/**
 * Whether an expression stands for a type: in an annotation, among the parents of a class, or by the case of its name.
 */
function isTypeExpression(node) {
    let top = node;
    while (PARTS_OF_TYPES.has(top.parent.type)) top = top.parent;
    return (
        top.parent.type === "type" ||
        top.parent.fieldName === "superclasses" ||
        isAlias(top.parent) ||
        (top.type === "subscript" && TYPING_GENERICS.test(field(top, "value")?.text))
    );
}

/** The type that a string names: `"Request"` or `"Optional[werkzeug.Request] | None"`. */
function quotedType(node, t) {
    const inner = [],
        one = (name) =>
            name[0] === "@" ? inner[name.slice(1)] : /^(?!None$)[\w.]+$/.test(name) ? dotted(name, node, t) : null;
    const either = (text) => t.any(text.split("|").map((name) => one(name.trim())));
    const apply = (_text, name, args) => `@${inner.push(generic(name, one(name), args.split(",").map(either), t)) - 1}`;
    let text = node.text.replace(/^\w*['"]+|['"]+$/g, "");
    // From the inside out, each becomes a number in the text.
    while (WITH_ARGUMENTS.test(text)) text = text.replace(WITH_ARGUMENTS, apply);
    return either(text);
}

/** The name in a parameter such as `*args: int`, or in `type Pairs[T] = list[tuple[T, T]]`. */
export function nameIn(node) {
    while (node && node.type !== "identifier")
        node = field(node, "name") ?? field(node, "left") ?? node.namedChildren[0];
    return node;
}

function dotted(name, node, t) {
    const [first, ...members] = name.split(".");
    return members.reduce((of, member) => t.get(of, member), t.named(first, node.scope, node.startIndex));
}

/** A type with its arguments, by terms. `Union[User, Admin]` can be each of them. */
function generic(name, of, args, t) {
    if (WRAPPERS.test(name)) return args[0];
    if (/(?:^|\.)Union$/.test(name)) return t.any(args);
    if (/(?:^|\.)Callable$/.test(name) && args.length === 2) return t.function([null], t.instance(args[1]));
    return t.with(of, GENERATOR.test(name) ? args.slice(0, 1) : args);
}

const applied = (of, args, t) =>
    generic(
        of.text,
        t.of(of),
        args.map((arg) => t.of(arg)),
        t,
    );
const typeIn = (node, t) => (node?.type === "string" ? quotedType(node, t) : t.of(node));

/** Binds each name on the left of `=`, `for` or `as` to its part of the value. */
function bind(target, value, declare, { isTyped = false, after = null } = {}) {
    if (!target) return;
    if (target.type === "identifier") declare.variable(target, value, { isTyped, after });
    else if (SEQUENCES.has(target.type))
        named(target).forEach((part, i) => bind(part, (t) => t.at(value(t), i), declare, { after }));
    else if (target.type === "list_splat_pattern") bind(target.namedChildren[0], () => null, declare);
    else if (target.type === "as_pattern_target" || target.type === "parenthesized_expression")
        bind(target.namedChildren[0], value, declare);
    else if (/^(?:self|cls)$/.test(field(target, "object")?.text))
        declare.field(field(target, "attribute").text, value, { isTyped });
}

const decorators = ({ parent }) =>
    parent.type === "decorated_definition"
        ? named(parent)
              .filter((c) => c.type === "decorator")
              .map((c) => c.text)
        : [];

/**
 * What the first parameter of a method is: the instance, the class for a class method, nothing special for a static
 * one.
 */
function receiver(method) {
    const marks = decorators(method).join("\n");
    if (/^@staticmethod/m.test(marks)) return null;
    const isOfClass =
        /^@classmethod/m.test(marks) || /^__(?:new|init_subclass|class_getitem)__$/.test(field(method, "name").text);
    return isOfClass ? (t) => t.class(method.opens, true) : (t) => t.self(method.opens);
}

function declareParameter(node, declare) {
    const { scope } = declare,
        name = nameIn(node),
        isMany = /splat/.test(node.type) || /splat/.test(node.namedChildren[0]?.type);
    if (!name) return;
    const isFirst =
        scope.node.type === "function_definition" &&
        scope.parent.kind === "class" &&
        node.parent.namedChildren[0] === node &&
        !isMany;
    const instance = isFirst ? receiver(scope.node) : null;
    if (instance) {
        declare.variable(name, instance, { isTyped: true });
        return;
    }
    const type = field(node, "type"),
        one = (t) => (type ? t.type(type) : (t.of(field(node, "value")) ?? passedTo(node, t)));
    declare.parameter(name, isMany ? (t) => t.with(t.literal(), [one(t)]) : one, {
        isTyped: Boolean(type),
        isRest: isMany,
    });
}

const PLAIN_DECORATORS =
    /(?:^|\.)(?:abstractmethod|asynccontextmanager|cache|cached_property|classmethod|contextmanager|dataclass|final|lru_cache|overload|override|property|setter|deleter|staticmethod|wraps)$/;

/** The declared result of a function. That of a `@contextmanager` is what `with` gives, and non-plain decorators can wrap a function into an object. */
function resultOf(node, t) {
    const type = field(node, "return_type"),
        [, isAsync] = decorators(node)
            .map((mark) => /^@(?:\w+\.)*(async)?contextmanager$/.exec(mark))
            .find(Boolean) ?? [null, null];
    if (type && isAsync !== null)
        return t.object([[isAsync ? "__aenter__" : "__enter__", t.function([], t.item(t.type(type), "key"))]]);
    if (type) return type;
    if (node.type !== "function_definition" || node.parent?.type !== "decorated_definition") return null;
    const decs = named(node.parent).filter((c) => c.type === "decorator");
    if (!decs.length) return null;
    const own = returnedIn(field(node, "body"))
        .filter((v) => v && v.type !== "none")
        .map((v) => t.of(v));
    if (own.some((v) => v != null)) return null;
    const wrapped = decs
        .map((d) => d.namedChildren[0])
        .filter((expr) => {
            if (!expr) return false;
            const head = expr.type === "call" ? field(expr, "function")?.text : expr.text;
            return head && !PLAIN_DECORATORS.test(head);
        })
        .map((expr) => t.step("known", t.call(t.of(expr), 1)))
        .filter((term) => term != null);
    return wrapped.length ? t.any(wrapped) : null;
}

/** The arguments without a name. In `next(x for x in users)` there are no parentheses around the only one. */
function positional(call) {
    const args = field(call, "arguments");
    return args.type === "generator_expression"
        ? [args]
        : args.namedChildren.filter(({ type }) => type !== "keyword_argument" && type !== "comment");
}

/** The types in `isinstance(x, (User, Admin))`, `isinstance(x, User | Admin)` and `except (KeyError, StoreError)`. */
const typesIn = (node) =>
    /^(?:tuple|binary_operator)$/.test(node.type) ? node.namedChildren.flatMap(typesIn) : [node];

/** The variables that a condition says something about when it holds, or when it does not, each with its value. */
function* tested(condition, holds) {
    const parts = named(condition),
        [name, type] = condition.type === "call" && parts[0].text === "isinstance" ? positional(condition) : [];
    if (condition.type === "parenthesized_expression") yield* tested(parts[0], holds);
    else if (condition.type === "not_operator") yield* tested(parts[0], !holds);
    else if (condition.type === "boolean_operator" && field(condition, "operator").text === (holds ? "and" : "or"))
        for (const part of parts) yield* tested(part, holds);
    else if (type && name.type === "identifier")
        yield [
            name,
            (t) =>
                holds
                    ? t.any(typesIn(type).map((one) => t.narrowed(t.type(one), t.of(name))))
                    : typesIn(type).reduce((of, one) => t.except(of, t.type(one)), t.of(name)),
        ];
}

function narrow(condition, holds, place, declare) {
    for (const [name, value] of tested(condition, holds)) declare.narrow(name.text, value, place);
}

const leaves = (block) =>
    /^(?:return|raise|continue|break)_statement$/.test(
        block.namedChildren.findLast(({ type }) => type !== "comment")?.type,
    );

/**
 * What follows in the same `if` knows that the condition did not hold, and after `return` the rest of the block too.
 */
function declareTest(node, declare) {
    const condition = field(node, "condition"),
        body = field(node, "consequence");
    narrow(condition, true, body, declare);
    narrow(
        condition,
        false,
        {
            startIndex: body.endIndex,
            endIndex: (leaves(body) || node.type === "elif_clause" ? node.parent : node).endIndex,
        },
        declare,
    );
}

const SAME_ELEMENTS = /^(?:deque|frozenset|iter|list|reversed|set|sorted|tuple)$/;
const listOf = (element, t) => t.with(t.literal(), [element]);
/** What other functions of the language make of collections. */
const BUILT_IN = {
    enumerate: ([of], t) => listOf(t.tuple([t.literal(), elementOf(of, t)]), t),
    filter: ([, of], t) => listOf(elementOf(of, t), t),
    groupby: ([of], t) => listOf(t.tuple([t.literal(), listOf(elementOf(of, t), t)]), t),
    map: ([by, ...all], t) => listOf(t.call(t.of(by), all.length), t),
    max: (all, t) => (all.length > 1 ? t.any(all.map((one) => t.of(one))) : elementOf(all[0], t)),
    min: (all, t) => BUILT_IN.max(all, t),
    next: ([of], t) => elementOf(of, t),
    zip: (all, t) => listOf(t.tuple(all.map((of) => elementOf(of, t))), t),
};

/** The member in `getattr(plugin, "setup")`. With a third argument, the code is ready for it to be missing. */
function memberByText(call) {
    const args = field(call, "function").text === "getattr" ? named(field(call, "arguments")) : [];
    return args.length === 2 && stringIn(args[1]) ? args[1] : null;
}

/** The name of the function of the language that a node calls, unless the file has another one with that name. */
function builtIn(node, t) {
    const name =
        node?.type === "call" ? field(node, "function").text.replace(/^(?:collections|itertools)\./, "") : null;
    const isKnown = SAME_ELEMENTS.test(name) || Object.hasOwn(BUILT_IN, name);
    if (!isKnown || t.lookup(name, node.scope, node.startIndex)) return null;
    return /^(?:collections|itertools)$/.test(t.imports.get(name)?.specifier ?? "itertools") ? name : null;
}

/** An element of a collection. `sorted(ages.items())` has the same pairs as `ages.items()`. */
const elementOf = (node, t) =>
    SAME_ELEMENTS.test(builtIn(node, t)) ? elementOf(positional(node)[0], t) : t.item(t.of(node), "key");

/**
 * What a parameter of a lambda gets from the call around it: an element of a list, as in `sorted(users, key=lambda
 * user: user.age)`.
 */
function passedTo(parameter, t) {
    const lambda = parameter.parent.parent,
        { parent } = lambda,
        call = parent.type === "keyword_argument" ? parent.parent.parent : parent.parent;
    const name = builtIn(call, t),
        lists = name ? positional(call).filter((arg) => arg !== lambda) : [],
        called = field(call, "function");
    if (name === "map" || name === "filter")
        return elementOf(lists[parameter.parent.namedChildren.indexOf(parameter)], t);
    if (/^(?:groupby|max|min|sorted)$/.test(name)) return BUILT_IN.max(lists, t);
    return field(called, "attribute")?.text === "sort" ? t.item(t.of(field(called, "object")), "key") : null;
}

const COMPREHENSIONS = always(
    "dictionary_comprehension generator_expression list_comprehension set_comprehension",
    "block",
);
/** A collection by the way to one of its elements. */
const collection =
    (...path) =>
    (node, t) =>
        t.with(t.literal(), [t.of(path.reduce(part, node))]);

export const python = {
    catchAll: ["__getattr__", "__getattribute__"],
    scopes: {
        class_definition: "class",
        type_alias_statement: "class",
        function_definition: "function",
        lambda: "function",
        ...COMPREHENSIONS,
    },
    names: new Set(["identifier"]),
    access: { attribute: ["object", "attribute"] },
    calls: { call: "function" },
    usesMro: true,
    carriers: { subscript: "value" },
    skip: new Set(["import_statement", "import_from_statement", "future_import_statement"]),
    builtins: new Set([
        "object",
        "str",
        "bytes",
        "int",
        "float",
        "bool",
        "len",
        "isinstance",
        "getattr",
        "hasattr",
        "print",
        "range",
        "Exception",
        "ValueError",
        "TypeError",
    ]),
    sharesNames: true,
    hasNamedArguments: true,
    callKwArgs(call) {
        const args = field(call, "arguments");
        if (!args || args.type !== "argument_list") return null;
        const keys = [];
        for (const arg of args.namedChildren) {
            if (arg.type !== "keyword_argument") continue;
            const k = field(arg, "name")?.text;
            if (k && !keys.includes(k)) keys.push(k);
        }
        return keys.length ? keys : null;
    },
    seesClassBody: true,
    refinesFields: true,
    isType: (node) => node.type === "type",
    sourceOf: (node) => (node.type === "decorated_definition" ? field(node, "definition") : null),
    resultOf,
    nameOf: (node) => (node.type === "lambda" ? null : nameIn(node)),
    returned: (node) => (node.type === "lambda" ? [field(node, "body")] : returnedIn(field(node, "body"))),
    outsideMembers: {
        ...COMMON_MEMBERS,
        ...each("popleft setdefault", element),
        ...each("__enter__ __aenter__", ({ args }) => args[0]),
    },
    indexer: "__getitem__",
    iterators: ["__iter__", "__next__"],
    submodule: (specifier, name) => (specifier.endsWith(".") ? `${specifier}${name}` : `${specifier}.${name}`),

    declare: {
        ...always("import_statement import_from_statement", declareImport),
        class_definition(node, declare) {
            for (const parent of named(field(node, "superclasses")).filter(({ type }) => type !== "keyword_argument")) {
                declare.parent(parent, (t) => t.of(parent));
                const of = parent.type === "subscript" ? field(parent, "value").text : "";
                if (/(?:^|\.)(?:Generic|Protocol)$/.test(of))
                    declare.typeParameters(parent.childrenForFieldName("subscript").map((name) => name.text));
            }
        },
        type_parameter(node, declare) {
            if (node.fieldName !== "type_parameters") return;
            for (const {
                namedChildren: [parameter],
            } of node.namedChildren) {
                const [name, bound] =
                    parameter.type === "constrained_type"
                        ? parameter.namedChildren.map((type) => type.namedChildren[0])
                        : [parameter];
                declare.typeParameter(name, (t) => t.of(bound));
            }
        },
        ...always("lambda_parameters parameters", (node, declare) =>
            node.namedChildren.forEach((parameter) => declareParameter(parameter, declare)),
        ),
        assignment(node, declare) {
            const rawType = field(node, "type"),
                type = !rawType || BARE_TYPE_WRAPPERS.test(rawType.text) ? null : rawType,
                right = field(node, "right"),
                { scope } = declare;
            const isMember = scope.kind === "class" && /(?:Enum|Flag)\b/.test(field(scope.node, "superclasses")?.text);
            const value = type
                ? (t) => t.type(type)
                : isMember
                  ? (t) => t.exactly(t.class(scope))
                  : (t) => dataclassFieldValue(right, t);
            bind(field(node, "left"), value, declare, { isTyped: Boolean(type), after: node });
        },
        named_expression(node, declare) {
            declare.scope = declare.scope.enclosingFunction; // Also in a comprehension.
            declare.variable(field(node, "name"), (t) => t.of(field(node, "value")));
        },
        ...always("for_in_clause for_statement", (node, declare) =>
            bind(field(node, "left"), (t) => elementOf(field(node, "right"), t), declare),
        ),
        ...always("elif_clause if_statement", declareTest),
        while_statement: (node, declare) => narrow(field(node, "condition"), true, field(node, "body"), declare),
        if_clause: (node, declare) => narrow(node.namedChildren[0], true, field(node.parent, "body"), declare),
        assert_statement: (node, declare) =>
            narrow(node.namedChildren[0], true, { startIndex: node.endIndex, endIndex: node.parent.endIndex }, declare),
        boolean_operator: (node, declare) =>
            narrow(field(node, "left"), field(node, "operator").text === "and", field(node, "right"), declare),
        conditional_expression: (node, declare) =>
            [0, 2].forEach((i) => narrow(node.namedChildren[1], i === 0, node.namedChildren[i], declare)),
        as_pattern(node, declare) {
            const { parent } = node,
                [value] = node.namedChildren,
                enter =
                    parent.type === "with_item" &&
                    (parent.parent.parent.children[0].type === "async" ? "__aenter__" : "__enter__");
            const given = (t) =>
                parent.type === "except_clause" ? t.any(typesIn(value).map((type) => t.type(type))) : t.of(value);
            bind(
                field(node, "alias"),
                (t) => (enter ? t.otherwise(t.call(t.get(t.of(value), enter), 0), t.of(value)) : given(t)),
                declare,
            );
        },
        type_alias_statement(node, declare) {
            declare.typeParameters(
                named(field(node, "left").namedChildren[0].namedChildren[1]).map((type) => type.text),
            );
            declare.alias((t) => t.of(field(node, "right")));
        },
        global_statement(node, declare) {
            for (const name of node.namedChildren) declare.outer(name);
        },
        keyword_argument: (node, declare) => declare.label(field(node, "name")),
        call(node, declare) {
            const member = memberByText(node);
            if (member) declare.use(member, (t) => t.of(node));
        },
        string(node, declare) {
            const isPlain = (name, t) => t.isPlain(name, t.lookup(name, node.scope, node.startIndex));
            const names = isTypeExpression(node) ? node.text.replace(/^\w*['"]/, "").matchAll(DOTTED_NAME) : [];
            for (const [name] of names)
                declare.use(node, (t) => (isPlain(name.split(".")[0], t) ? null : dotted(name, node, t)));
        },
    },

    terms: {
        call(node, t) {
            const called = field(node, "function"),
                args = named(field(node, "arguments"));
            if (called.text === "super") return args.length >= 1 ? t.above(t.of(args[0])) : t.super(node.scope);
            if (/(?:^|\.)cast$/.test(called.text) && args.length === 2) return t.instance(typeIn(args[0], t));
            if (/(?:^|\.)TypedDict$/.test(called.text) && args[1]?.type === "dictionary")
                return functionalTypedDict(args[1], t);
            if (/(?:^|\.)TypeVar$/.test(called.text)) {
                const bound = args.find((arg) => field(arg, "name")?.text === "bound")?.childForFieldName("value");
                return t.param(args[0].text.slice(1, -1), typeIn(bound, t));
            }
            const load = loadOf(node);
            if (load?.target) return t.module(load.loader === "__import__" ? load.target.split(".")[0] : load.target);
            const member = memberByText(node);
            if (member) return t.get(t.of(args[0]), stringIn(member));
            const name = builtIn(node, t);
            if (name && args.length)
                return SAME_ELEMENTS.test(name) ? listOf(elementOf(node, t), t) : BUILT_IN[name](positional(node), t);
            const key =
                called.type === "attribute" && field(called, "attribute")?.text === "get" && args.length >= 1
                    ? stringIn(args[0])
                    : null;
            if (key) return t.otherwise(t.get(t.of(field(called, "object")), key), t.call(t.of(called), args.length));
            return t.call(t.of(called), args.length);
        },
        type: (node, t) => (/^(?:\w+\.)?Self$/.test(node.text) ? t.self(node.scope) : inner(node, t)),
        subscript(node, t) {
            const of = field(node, "value");
            if (!isTypeExpression(node) && !TYPE_NAME.test(of.text)) {
                const sub = field(node, "subscript");
                if (sub?.type === "slice") return t.call(t.get(t.of(of), "slice"), 0);
                const key = stringIn(sub);
                return key ? t.otherwise(t.get(t.of(of), key), t.item(t.of(of))) : t.item(t.of(of));
            }
            return applied(
                of,
                node
                    .childrenForFieldName("subscript")
                    .flatMap((arg) => (arg.type === "tuple" ? arg.namedChildren : [arg])),
                t,
            );
        },
        generic_type: ({ namedChildren: [of, args] }, t) => applied(of, named(args), t),
        ...always("assignment named_expression", (node, t) => t.of(node.namedChildren.at(-1))),
        ...always("await parenthesized_expression", inner),
        conditional_expression: (node, t) => t.any([t.of(node.namedChildren[0]), t.of(node.namedChildren[2])]),
        ...always("binary_operator boolean_operator union_type", (node, t) =>
            t.any(node.namedChildren.map((part) => t.of(part))),
        ),
        ...always("expression_list tuple", (node, t) => t.tuple(node.namedChildren.map((part) => t.of(part)))),
        ...always("list set", collection(0)),
        ...always("generator_expression list_comprehension set_comprehension", collection("body")),
        dictionary: collection(0, "value"),
        dictionary_comprehension: collection("body", "value"),
        lambda: (node, t) => t.signature(node.opens),
        string: (node, t) => (isTypeExpression(node) ? quotedType(node, t) : t.literal()),
        ...always("false float integer true", (_node, t) => t.literal()),
    },
};

function dataclassFieldValue(right, t) {
    if (right?.type !== "call") return t.of(right);
    const fn = field(right, "function")?.text ?? "";
    if (!/(?:^|\.)field$/.test(fn)) return t.of(right);
    const args = named(field(right, "arguments"));
    const factory = args.find((a) => a.type === "keyword_argument" && field(a, "name")?.text === "default_factory");
    if (factory) return t.call(t.of(field(factory, "value")), 0);
    const def = args.find((a) => a.type === "keyword_argument" && field(a, "name")?.text === "default");
    if (def) return t.of(field(def, "value"));
    return t.of(right);
}

function functionalTypedDict(dictNode, t) {
    const entries = [];
    for (const pair of named(dictNode)) {
        if (pair.type !== "pair") continue;
        const key = stringIn(field(pair, "key"));
        const val = field(pair, "value");
        if (key && val) entries.push([key, t.instance(typeIn(val, t))]);
    }
    return entries.length ? t.object(entries) : null;
}
