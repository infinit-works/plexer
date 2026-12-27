/**
 * How Elixir names and calls things: modules with functions by their number of arguments, aliases, imports, macros and
 * protocols.
 */
import { USE } from "./collect.js";
import { child, field, named } from "./nodes.js";

const MODULES = new Set(["defmodule", "defprotocol", "defimpl"]);
const FUNCTIONS = new Set([
    "def",
    "defp",
    "defdelegate",
    "defguard",
    "defguardp",
    "defmacro",
    "defmacrop",
    "defn",
    "defnp",
]);
/** Words that look like calls. */
const KEYWORDS = new Set([
    ...MODULES,
    ...FUNCTIONS,
    "defstruct",
    "defexception",
    "defoverridable",
    "alias",
    "import",
    "require",
    "use",
    "case",
    "cond",
    "for",
    "if",
    "quote",
    "receive",
    "super",
    "try",
    "unless",
    "unquote",
    "unquote_splicing",
    "with",
]);
const TYPE_ATTRIBUTES = /^(?:spec|type|typep|opaque|callback|macrocallback)$/;
/** Functions that return their third argument when they find nothing: `Keyword.get(opts, :repo, App.Repo)`. */
const HAS_DEFAULT = /^(?:Application\.(?:get|compile)_env|(?:Keyword|Map)\.get)$/;
/** What takes the names of functions. For all others, as in `field :age`, an atom names something new. */
const TAKES_FUNCTION = /^(?:on_load|pipe_through|plug|setup|setup_all)$/;

const operator = (node) => field(node, "operator")?.text;
const statements = (block) => named(block).filter((node) => !node.type.endsWith("_block"));
const inside = (node, type) => [
    ...(node.type === type ? [node] : []),
    ...node.namedChildren.flatMap((one) => inside(one, type)),
];

/** The name in a call without a module. */
export const calledName = (call) => {
    const target = field(call, "target");
    return target?.type === "identifier" ? target.text : null;
};
const argumentsIn = (call) => named(child(call, "arguments"));
const keyOf = (pair) => field(pair, "key").text.replace(/:\s*$/, "");

/** The value of `as:` in `alias App.Store, as: DB`. */
const option = (call, key) =>
    field(
        named(argumentsIn(call).at(-1)).find((pair) => pair.type === "pair" && keyOf(pair) === key),
        "value",
    );

/** `new(name)` in `def new(name) when is_binary(name), do: …`. */
function headerOf(node) {
    const [first] = argumentsIn(node);
    return first?.type === "binary_operator" && operator(first) === "when" ? field(first, "left") : first;
}
function functionName(node) {
    const header = headerOf(node),
        name = header?.type === "call" ? field(header, "target") : header;
    return name?.type === "identifier" ? name : null;
}

/** The kind and the name of what a call defines. */
export function definedBy(call) {
    const defines = call.type === "call" ? calledName(call) : null;
    if (FUNCTIONS.has(defines)) return ["function", functionName(call)];
    const [name] = MODULES.has(defines) ? argumentsIn(call) : [];
    return name?.type === "alias" ? [defines === "defimpl" ? "class" : "module", name] : [];
}

/**
 * `trim` in `trim(name)`, `Mod.trim(name)`, `Mod.trim` and `&@mod.trim/1`, but nothing in `user.name`, which reads a
 * field.
 */
function nameIn(call) {
    const target = field(call, "target");
    if (target.type === "identifier") return KEYWORDS.has(target.text) ? null : target;
    const name = target.type === "dot" ? field(target, "right") : null;
    return name?.type === "identifier" &&
        (child(call, "arguments") || isModule(field(target, "left")) || isCapture(call.parent))
        ? name
        : null;
}
const moduleIn = (call) => (nameIn(call) ? field(field(call, "target"), "left") : null);

const isPiped = (node) =>
    node.parent.type === "binary_operator" && operator(node.parent) === "|>" && field(node.parent, "right") === node;
/** `&trim/1` */
const isCapture = (node) =>
    node.type === "binary_operator" &&
    operator(node) === "/" &&
    node.parent.type === "unary_operator" &&
    operator(node.parent) === "&" &&
    field(node, "right").type === "integer";

const isModule = (node) => node?.type === "alias" || (node?.type === "identifier" && node.text === "__MODULE__");
/**
 * `:run` where a module, a function and a list of arguments follow each other: `apply(App.Worker, :run, [job])`. In a
 * tuple, the list often misses the arguments that whoever gets the tuple adds.
 */
const atomIn = (list) =>
    list.namedChildren.find(
        (node, i, all) => node.type === "atom" && isModule(all[i - 1]) && all[i + 1]?.type === "list",
    ) ?? null;
const textOf = (atom) => atom.text.replace(/^:/, "");

/** Whether a node is an argument of a call without a module in the body of a module, where a macro can use it later. */
const isInBody = (node) =>
    calledName(node.parent) && !KEYWORDS.has(calledName(node.parent)) && node.scope.enclosingFunction.kind === "class";

/**
 * The atoms that name functions there: `:show` in `get "/", UserController, :show`, `:load` in `plug :load when …` and
 * both in `setup [:a, :b]`.
 */
function namedLater(list) {
    const [first] = list.namedChildren.map((node) => (operator(node) === "when" ? field(node, "left") : node)),
        named = first?.type === "list" ? first.namedChildren : [first];
    const own = TAKES_FUNCTION.test(calledName(list.parent)) ? named.filter((node) => node?.type === "atom") : [];
    return [
        ...own.map((atom) => [null, atom]),
        ...list.namedChildren
            .filter((node, i, all) => node.type === "atom" && isModule(all[i - 1]))
            .map((atom) => [atom.previousNamedSibling, atom]),
    ];
}

/**
 * The modules around a node in blocks such as `scope "/", AppWeb do … end`: there, `UserController` can be short for
 * `AppWeb.UserController`.
 */
function prefixOf(node) {
    const names = [];
    for (let call = node.parent; call && !MODULES.has(calledName(call)); call = call.parent) {
        const module =
            call.type === "call" && child(call, "do_block") && node.parent.parent !== call
                ? argumentsIn(call).find(isModule)
                : null;
        if (module) names.unshift(fullName(module, call.scope));
    }
    return names.join(".");
}

/** The full name of a module, where `User.Address` can be short for `App.User.Address`. */
function fullName(node, scope) {
    if (node.type === "dot") return `${fullName(field(node, "left"), scope)}.${field(node, "right")?.text}`;
    if (node.type !== "alias") return scope.closest((s) => s.fullName)?.fullName;
    const [first, ...rest] = node.text.split(".");
    let known;
    scope.closest(
        (s) =>
            (known = s.names.get(first)?.findLast((binding) => binding.fullName && binding.start <= node.startIndex)),
    );
    return [known?.fullName ?? first, ...rest].join(".").replace(/^Elixir\./, "");
}

/** The modules that `alias`, `import`, `require` and `use` name, such as `App.{Repo, User}`. */
export function modulesIn(call, nameOf = (node) => node.text) {
    const [first] = argumentsIn(call),
        several = first?.type === "dot" && field(first, "right")?.type === "tuple" ? field(first, "right") : null;
    if (several) return several.namedChildren.map((node) => `${nameOf(field(first, "left"))}.${node.text}`);
    return first?.type === "alias" || first?.type === "dot" ? [nameOf(first)] : [];
}

/** `short` stands for a module from here to the end of the block. */
function shorten(short, name, node, { scope }) {
    scope.bind(short, { start: node.endIndex, scope, isAlias: true, fullName: name, value: () => null });
}

function declareModule(node, declare) {
    const { scope } = declare,
        [name] = argumentsIn(node),
        outer = scope.parent;
    scope.bind("__MODULE__", { start: 0, scope, isTypeParameter: true, value: (t) => t.class(scope) });
    declare.alias((t) => t.any((scope.injected ?? []).map((value) => value(t))));
    if (calledName(node) === "defimpl") {
        const protocol = fullName(name, outer),
            type = option(node, "for");
        for (const alias of type ? inside(type, "alias") : []) declare.label(alias);
        declare.parent(name, (t) => t.global(protocol), USE.IMPLEMENTS);
    } else if (name?.type === "alias") {
        const around = outer.closest((s) => s.fullName)?.fullName,
            prefix = around ? `${around}.` : "",
            [first] = name.text.split(".");
        scope.fullName = prefix + name.text;
        declare.global(scope.fullName, scope.suffix);
        if (around)
            outer.bind(first, { start: 0, scope: outer, isAlias: true, fullName: prefix + first, value: () => null });
    }
}

function declareFunction(node, declare) {
    const header = headerOf(node),
        name = functionName(node);
    if (!name) return;
    // In `def list(table, opts \\ [])` without a body, the default is for all clauses that follow.
    const parameters = header.type === "call" ? argumentsIn(header) : [],
        defaults = (declare.scope.parent.defaults ??= new Map()),
        key = `${name.text}/${parameters.length}`;
    const optional = parameters.filter((parameter) => operator(parameter) === "\\\\").length || defaults.get(key) || 0;
    defaults.set(key, optional);
    // Also inside an `if` or a `describe`, a function belongs to the whole module, or else to the quoted code.
    let block = node.parent;
    while (
        block &&
        !(block.type === "do_block" && (MODULES.has(calledName(block.parent)) || calledName(block.parent) === "quote"))
    )
        block = block.parent;
    const home = block?.opens,
        outer = declare.scope.parent;
    if (home && home !== outer) home.bind(name.text, outer.names.get(name.text).at(-1));
    parameters.forEach((_, i) => declare.parameter(null, undefined, { isOptional: i >= parameters.length - optional }));
    const target = option(node, "to"),
        as = option(node, "as");
    if (target && calledName(node) === "defdelegate")
        declare.use(name, (t) => t.get(t.of(target), as ? textOf(as) : name.text));
}

/** The names of `only: [money: 1]`, or null for `only: :macros`. */
const namesIn = (list) => (list?.type === "list" ? inside(list, "pair").map(keyOf) : null);

/** What `use` and the like bring into a module: the definitions, imports and aliases of a `quote` block. */
function quoted(node, t) {
    const block = child(node, "do_block");
    if (!block) return null;
    const members = [...block.opens.names]
        .map(([name, bindings]) => [name, bindings.at(-1)])
        .flatMap(([name, { suffix, fullName: module }]) => {
            const term = suffix !== undefined ? t.def(suffix) : module ? t.global(module) : null;
            return term === null ? [] : [[name, term]];
        });
    const others = statements(block)
        .filter((one) => calledName(one) === "unquote")
        .map((one) => t.of(one));
    return t.any([
        members.length ? t.object(members) : null,
        ...(block.opens.included ?? []).map(({ value }) => value(t)),
        ...others,
    ]);
}

/** The code that a macro of another module writes into this one. */
function inject(value, declare) {
    const { scope } = declare;
    declare.include(value);
    if (scope.enclosingFunction.kind === "class") (scope.enclosingClass.injected ??= []).push(value);
}

const CALLS = {
    alias(node, declare) {
        const as = option(node, "as");
        for (const alias of inside(node, "alias")) declare.label(alias);
        for (const name of modulesIn(node, (module) => fullName(module, declare.scope)))
            shorten(as ? as.text : name.split(".").at(-1), name, node, declare);
    },
    require(node, declare) {
        if (option(node, "as")) CALLS.alias(node, declare);
        else for (const alias of inside(node, "alias")) declare.label(alias);
    },
    import(node, declare) {
        const only = namesIn(option(node, "only")),
            except = namesIn(option(node, "except")) ?? [];
        const accepts = (name) => /^[^A-Z]/.test(name) && (only ? only.includes(name) : !except.includes(name));
        for (const alias of inside(node, "alias")) declare.label(alias);
        for (const name of modulesIn(node, (module) => fullName(module, declare.scope))) {
            const value = (t) => {
                const module = t.global(name);
                return only ? t.object(only.map((one) => [one, t.get(module, one)])) : module;
            };
            declare.include(value, accepts);
        }
    },
    use(node, declare) {
        const { scope } = declare,
            which = argumentsIn(node)[1],
            makers = which?.type === "atom" ? ["__using__", textOf(which)] : ["__using__"];
        for (const name of modulesIn(node, (module) => fullName(module, scope))) {
            const injected = (t) => t.any(makers.map((maker, i) => t.call(t.get(t.global(name), maker), i ? 0 : 1)));
            makers.forEach((maker, i) =>
                declare.use(i ? which : field(node, "target"), (t) => t.get(t.global(name), maker)),
            );
            inject(injected, declare);
        }
    },
    /** `using do quote do … end end` in an `ExUnit.CaseTemplate`. */
    using(node, declare) {
        const quote = statements(child(node, "do_block")).at(-1);
        if (calledName(quote) === "quote") declare.field("__using__", (t) => t.function([], t.of(quote)));
    },
};

export const elixir = {
    scopes: {
        call: (node) => (MODULES.has(calledName(node)) ? "class" : FUNCTIONS.has(calledName(node)) ? "function" : null),
        do_block: "block",
        stab_clause: "block",
    },
    names: new Set(["identifier", "alias"]),
    access: {},
    sends: { call: [moduleIn, nameIn] },
    calls: {
        call: "target",
        binary_operator: (node) =>
            isCapture(node) ? field(node, "left") : operator(node) === "|>" ? field(node, "right") : null,
        arguments: atomIn,
    },
    builtins: new Set([
        "abs",
        "apply",
        "binding",
        "byte_size",
        "div",
        "elem",
        "exit",
        "get_in",
        "hd",
        "inspect",
        "is_atom",
        "is_binary",
        "is_boolean",
        "is_float",
        "is_function",
        "is_integer",
        "is_list",
        "is_map",
        "is_nil",
        "is_number",
        "is_pid",
        "is_struct",
        "is_tuple",
        "length",
        "make_ref",
        "map_size",
        "max",
        "min",
        "node",
        "not",
        "put_elem",
        "put_in",
        "raise",
        "rem",
        "reraise",
        "round",
        "self",
        "send",
        "spawn",
        "spawn_link",
        "throw",
        "tl",
        "to_string",
        "trunc",
        "tuple_size",
        "update_in",
        "__MODULE__",
    ]),
    hasExactArity: true,
    runsAlone: (path) => path.endsWith("_test.exs"),
    isType: (node) =>
        node.type === "unary_operator" &&
        operator(node) === "@" &&
        TYPE_ATTRIBUTES.test(calledName(field(node, "operand"))),
    nameOf: (node) => (MODULES.has(calledName(node)) ? argumentsIn(node)[0] : functionName(node)),
    resultOf: () => null,

    /** Only a module or quoted code tells what another call means. */
    returned(node) {
        const body = option(node, "do") ?? statements(child(node, "do_block")).at(-1);
        return body?.type === "alias" || calledName(body) === "quote" ? [body] : [];
    },

    argumentsOf(node) {
        if (node?.type === "arguments") return named(atomIn(node).nextNamedSibling);
        if (node?.type === "binary_operator")
            return isCapture(node) ? Array(Number(field(node, "right").text)) : [field(node, "left")];
        if (node?.type !== "call") return null;
        if (isCapture(node.parent)) return Array(Number(field(node.parent, "right").text));
        if (calledName(node) === "use") return argumentsIn(node).slice(0, 1);
        const block = child(node, "do_block");
        return [
            ...(isPiped(node) ? [field(node.parent, "left")] : []),
            ...argumentsIn(node),
            ...(block ? [block] : []),
        ];
    },

    declare: {
        call(node, declare) {
            const name = calledName(node);
            if (MODULES.has(name)) declareModule(node, declare);
            else if (FUNCTIONS.has(name)) declareFunction(node, declare);
            else if (Object.hasOwn(CALLS, name)) CALLS[name](node, declare);
        },
        // A variable. Only a pipe or `&` can use the bare name of a function.
        identifier: (node, declare) => {
            if (elixir.calls.binary_operator(node.parent) !== node) declare.label(node);
        },
        struct(node, declare) {
            const module = (t) => t.of(node.namedChildren[0]);
            declare.use(node, (t) => t.first([t.get(module(t), "struct"), t.get(module(t), "exception")]));
        },
        binary_operator(node, declare) {
            const name = field(node, "left"),
                value = field(node, "right");
            if (name.type === "identifier" && /^(?:=|\\\\)$/.test(operator(node)))
                declare.variable(name, (t) => t.of(value) ?? t.literal(), { after: node, isData: true });
        },
        unary_operator(node, declare) {
            const { scope } = declare,
                attribute = operator(node) === "@" ? field(node, "operand") : null;
            const name = calledName(attribute),
                [value] = argumentsIn(attribute);
            if (!name || !value) return;
            declare.label(field(attribute, "target"));
            if (TYPE_ATTRIBUTES.test(name)) for (const call of inside(value, "call")) declare.label(nameIn(call));
            if (name === "behaviour" && value.type === "alias" && scope.enclosingFunction.kind === "class") {
                declare.label(value);
                declare.parent(value, (t) => t.of(value), USE.IMPLEMENTS, null);
            }
            if (name === "before_compile") inject((t) => t.call(t.get(t.of(value), "__before_compile__"), 1), declare);
            scope.bind(`@${name}`, { start: node.endIndex, scope, value: (t) => t.of(value) ?? t.literal() });
        },
        arguments(node, declare) {
            declareNamedByAtom(node, declare);
            const later = isInBody(node) ? namedLater(node) : [];
            for (const [module, atom] of later)
                if (atom !== atomIn(node))
                    declare.use(atom, (t) =>
                        module
                            ? t.get(t.of(module), textOf(atom))
                            : t.named(textOf(atom), node.scope, atom.startIndex, false, true),
                    );
        },
        tuple: declareNamedByAtom,
    },

    terms: {
        alias(node, t) {
            const { parent } = node,
                whole = parent.type === "dot" && field(parent, "right") === node ? parent : node,
                name = fullName(whole, node.scope),
                prefix = prefixOf(node);
            return t.first([
                prefix ? t.global(`${prefix}.${name}`) : null,
                t.global(name),
                ...t.included(node.text, node.scope),
            ]);
        },
        dot: (node, t) => (field(node, "right")?.type === "alias" ? t.global(fullName(node, node.scope)) : null),
        call(node, t) {
            const target = field(node, "target"),
                args = argumentsIn(node);
            if (target.text === "quote") return quoted(node, t);
            if (target.text === "unquote") return t.of(args[0]);
            if (HAS_DEFAULT.test(target.text) && args.length === 3) return t.of(args[2]);
            return nameIn(node) ? t.call(t.called(node), elixir.argumentsOf(node).length) : t.literal();
        },
        unary_operator(node, t) {
            const operand = field(node, "operand");
            return operator(node) === "@" && operand.type === "identifier"
                ? t.named(`@${operand.text}`, node.scope, node.startIndex)
                : t.literal();
        },
        binary_operator: (node, t) =>
            operator(node) === "||" ? t.any([t.of(field(node, "left")), t.of(field(node, "right"))]) : t.literal(),
        ...Object.fromEntries(
            [
                "atom",
                "string",
                "charlist",
                "integer",
                "float",
                "list",
                "tuple",
                "map",
                "sigil",
                "access_call",
                "anonymous_function",
            ].map((type) => [type, (_node, t) => t.literal()]),
        ),
    },
};

function declareNamedByAtom(node, declare) {
    const atom = atomIn(node);
    if (atom) declare.use(atom, (t) => t.get(t.of(atom.previousNamedSibling), textOf(atom)));
}
