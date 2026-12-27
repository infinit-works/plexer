/** How R names, types and calls things: plain functions, S3 and S4 methods, R6 and reference classes. */
import { posix } from "node:path";
import { field, named } from "./nodes.js";

const LEFT_ASSIGN = new Set(["<-", "<<-", "="]);
const RIGHT_ASSIGN = new Set(["->", "->>"]);
const PIPE = /^(?:\|>|%(?:<>|T|!)?>%)$/;
export const MEMBER_LISTS = new Set(["public", "private", "active", "methods"]);

/** Functions of R itself that call the method for the class of their first argument. */
export const BASE_GENERICS = new Set([
    "print",
    "format",
    "summary",
    "plot",
    "str",
    "toString",
    "as.character",
    "as.list",
    "as.data.frame",
    "as.vector",
    "as.numeric",
    "as.matrix",
    "length",
    "dim",
    "names",
    "rev",
    "sort",
    "unique",
    "predict",
    "coef",
    "residuals",
    "fitted",
    "update",
    "merge",
    "all.equal",
    "anova",
    "confint",
    "vcov",
    "logLik",
]);

/** Functions that return their first argument, or part of it. */
const RETURNS_FIRST =
    /^(?:append|force|head|identity|invisible|isolate|local|rev|sort|suppress\w+|tail|try|tryCatch|unique|withCallingHandlers)$/;
/**
 * Functions that pass each element of a collection to a function. In those of the second kind the function comes first.
 */
const MAPS_LIST =
    /^(?:[lsv]apply|mclapply|(?:future_)?i?(?:map|walk)(?:2|_(?:at|chr|dbl|df[cr]?|if|int|lgl|vec))?|keep|discard|detect|some|every)$/;
const MAPS_FUNCTION = /^(?:Map|Filter|Find|Position)$/;
/** Functions that make another function. */
const MAKES_FUNCTION =
    /^(?:approxfun|as_mapper|compose|(?:event)?[Rr]eactive(?:Val)?|get|match\.fun|memoi[sz]e|partial|splinefun|Vectorize)$/;
/** Functions that run a block of code in an environment of its own. */
const OWN_ENVIRONMENT = /^(?:describe|it|local|observe\w*|reactive|render\w+|test_that)$/;
/** Functions that read a bare name as a column of a table, or don't evaluate it at all. */
const READS_COLUMNS =
    /^(?:aes|arrange|bquote|count|distinct|expr|filter|group_by|mutate|pull|quote|quo|relocate|rename|select|slice_\w+|subset|substitute|summari[sz]e|transform|transmute|vars|with|within)$/;
/** What an assignment can give a variable that is no function. */
const DATA = new Set([
    "binary_operator",
    "complex",
    "float",
    "inf",
    "integer",
    "na",
    "nan",
    "null",
    "string",
    "subset",
    "true",
    "false",
    "unary_operator",
]);

const operator = (node) => field(node, "operator")?.text;
const textOf = (string) => (string?.type === "string" ? string.text.replace(/^\w?["']|["']$/g, "") : null);
const values = (list) => list.map(({ value }) => value);

/** The name of the called function, without its package. */
export function calledName(call) {
    const called = call?.type === "call" ? field(call, "function") : null;
    return called?.type === "namespace_operator"
        ? field(called, "rhs")?.text
        : called?.type === "identifier"
          ? called.text
          : null;
}

export const argumentsOf = (call) =>
    named(field(call, "arguments"))
        .filter((node) => node.type === "argument")
        .map((node) => ({ name: field(node, "name")?.text, value: field(node, "value") }));

/** An argument by its name or else by its position among those without a name. */
export function argument(call, name, position) {
    const all = argumentsOf(call);
    return all.find((one) => one.name === name)?.value ?? all.filter((one) => !one.name)[position]?.value ?? null;
}

/** The arguments with the one that a pipe passes: `users |> show(10)` is `show(users, 10)`. */
function allArguments(call) {
    const { parent } = call,
        isPiped = parent.type === "binary_operator" && field(parent, "rhs") === call && PIPE.test(operator(parent));
    return [...(isPiped ? [{ value: field(parent, "lhs") }] : []), ...argumentsOf(call)];
}

/**
 * `name <- value` or `value -> name`, also when the parser took it for the end of a function: `function(x) x -> name`.
 */
export function assignment(node) {
    if (node.type === "function_definition") {
        const end = field(node, "body");
        return end?.type === "binary_operator" && RIGHT_ASSIGN.has(operator(end))
            ? { name: field(end, "rhs"), value: node }
            : null;
    }
    if (node.type !== "binary_operator") return null;
    const [left, right] = [field(node, "lhs"), field(node, "rhs")];
    if (LEFT_ASSIGN.has(operator(node))) return { name: left, value: right };
    return RIGHT_ASSIGN.has(operator(node)) && node.parent.type !== "function_definition"
        ? { name: right, value: left }
        : null;
}

/** The lists in `public = list(…)` or `public = c(Shared$public, list(…))`. */
export const memberLists = (value) =>
    calledName(value) === "list"
        ? [value]
        : calledName(value) === "c"
          ? values(argumentsOf(value)).flatMap(memberLists)
          : [];

/** An R6 class, a reference class, or a list with the members for one. */
export const isClassWithMembers = (node) =>
    /^(?:R6Class|setRefClass)$/.test(calledName(node)) ||
    (calledName(node) === "list" &&
        argumentsOf(node).some(
            ({ name, value }) => (name === "public" || name === "private") && calledName(value) === "list",
        ));
const isClass = (node) => node.type === "call" && (isClassWithMembers(node) || calledName(node) === "setClass");

/** The call that a value is an argument of. */
const callAround = (value) => (value.parent.type === "argument" ? value.parent.parent.parent : null);
const isMethodOf = (fn, setter) => calledName(callAround(fn)) === setter;

/** The names of S4 classes and those in a `class` attribute are strings, apart from the names of functions. */
const classNamed = (name, t) => t.global(`class.${name}`);
const instanceOf = (name, t) => (name ? t.instance(classNamed(name, t)) : null);
/** The strings of `"Base"`, `c("Base", "Other")` or `signature("Base")`. */
export const strings = (node) =>
    node?.type === "string"
        ? [node]
        : /^(?:c|signature)$/.test(calledName(node))
          ? values(argumentsOf(node)).filter((value) => value?.type === "string")
          : [];

const isNew = (node) => node.type === "extract_operator" && field(node, "rhs")?.text === "new";

/** The parts of `describe.user`: any part before a dot can be the name of a generic function. */
export const splitsOf = (name) =>
    [...name.matchAll(/(?<=.)\.(?=.)/g)].map(({ index }) => [name.slice(0, index), name.slice(index + 1)]);

/** The collection whose elements a function gets when it is passed to `lapply` or `map`. */
function mappedBy(fn) {
    const call = callAround(fn),
        name = calledName(call),
        given = name ? values(allArguments(call)) : [];
    return MAPS_LIST.test(name) ? given[0] : MAPS_FUNCTION.test(name) ? given[1] : null;
}

/** The last value of a body and those of `return`. Without those that say that there is no value. */
function returnedValues(node) {
    if (!node || node.type === "null" || calledName(node) === "stop") return [];
    if (node.type === "braced_expression")
        return [...node.namedChildren.slice(0, -1).flatMap(returnCalls), ...returnedValues(node.namedChildren.at(-1))];
    if (node.type === "if_statement")
        return [field(node, "consequence"), field(node, "alternative")].flatMap(returnedValues);
    return returnCalls(node).length ? returnCalls(node) : [node];
}

function returnCalls(node) {
    if (node.type === "function_definition") return [];
    if (node.type === "call" && field(node, "function").type === "return")
        return returnedValues(argumentsOf(node)[0]?.value);
    return node.namedChildren.flatMap(returnCalls);
}

function declareClass(node, declare) {
    const { scope } = declare,
        isReference = calledName(node) === "setRefClass";
    const bind = (name, value, isAlias = false) =>
        scope.bind(name, { start: 0, scope, isTypeParameter: true, isAlias, value });
    const declareMember = (name, value) => {
        declare.field(name, value);
        // Only a reference class sees them without `self`.
        if (isReference) bind(name, (t) => t.get(t.self(scope), name), true);
    };
    for (const name of ["self", "private", ".self"]) bind(name, (t) => t.self(scope));
    bind("super", (t) => t.super(scope));
    const name = textOf(argumentsOf(node)[0]?.value),
        parent = argument(node, "inherit");
    if (name) declare.global(`class.${name}`, scope.suffix);
    if (parent) declare.parent(parent, (t) => t.of(parent));
    for (const base of strings(argument(node, "contains"))) declare.parent(base, (t) => classNamed(textOf(base), t));
    for (const list of MEMBER_LISTS) {
        const members = argument(node, list);
        for (const { name: member, value } of memberLists(members).flatMap(argumentsOf))
            declareMember(member, (t) => t.of(value));
        for (const value of members ? values(argumentsOf(members)) : [])
            if (value?.type === "extract_operator") declare.parent(value, (t) => t.of(field(value, "lhs")), null);
    }
    for (const { name: slot, value } of argumentsOf(
        argument(node, "slots") ?? argument(node, "fields") ?? argument(node, "representation", 1),
    ))
        if (slot) declareMember(slot, (t) => instanceOf(textOf(value), t));
}

/** Names that can't stand for a function where they are. */
function labelColumns(node, declare) {
    if (node.type === "function_definition") return;
    const parts = node.type === "call" ? values(argumentsOf(node)) : node.namedChildren,
        name = calledName(node);
    parts.forEach((part, i) => {
        if (part?.type !== "identifier") {
            if (part) labelColumns(part, declare);
        } else if (i === 0 || !(MAPS_LIST.test(name) || name === "across")) declare.label(part);
    });
}

/** Calls whose arguments name a function or a class with a string. */
const CALLS = {
    UseMethod: (node, declare) => declare.generic(textOf(argumentsOf(node)[0]?.value)),
    setGeneric(node, declare) {
        const { scope } = declare,
            name = textOf(argument(node, "name", 0));
        if (name) scope.bind(name, { start: 0, scope, value: (t) => t.methods(name) });
    },
    callSuper(node, declare) {
        const method = declare.scope.closest(
            (scope) => scope.kind === "function" && scope.node.parent.type === "argument",
        );
        if (method)
            declare.use(field(node, "function"), (t) => t.get(t.super(method), field(method.node.parent, "name").text));
    },
    callNextMethod(node, declare) {
        const method = declare.scope.closest((scope) => scope.next);
        if (method) declare.use(field(node, "function"), method.next);
    },
    new(node, declare) {
        const name = textOf(argument(node, "Class", 0));
        if (name) declare.use(field(node, "function"), (t) => classNamed(name, t));
    },
    ...Object.fromEntries([".C", ".Call", ".External", ".External2"].map((name) => [name, callNative])),
    "do.call": (node, declare) => useNamed(argument(node, "what", 0), node, declare),
    "match.fun": (node, declare) => useNamed(argument(node, "FUN", 0), node, declare),
};

/**
 * `.Call(shop_width, x)`, `.Call("shop_width", x)` and `.Call(dll$shop_width, x)` run a function of the C or C++ code.
 */
function callNative(node, declare) {
    const symbol = argument(node, ".NAME", 0),
        name = textOf(symbol) ?? (field(symbol, "rhs") ?? symbol)?.text.replaceAll("`", "");
    if (name) declare.use(field(node, "function"), (t) => t.foreign(name));
}

function useNamed(name, call, declare) {
    if (name?.type === "string")
        declare.use(field(call, "function"), (t) => t.named(textOf(name), call.scope, call.startIndex, false, true));
}

/** Declares a function as the method of a generic one. Returns the class it is for, where that is certain. */
function declareMethod(node, declare) {
    const { scope } = declare,
        call = callAround(node),
        name = assignment(node.parent)?.name.text;
    if (calledName(call) === "setMethod") {
        const generic = textOf(argument(call, "f", 0)),
            of = textOf(strings(argument(call, "signature", 1))[0]);
        if (!generic || !of) return null;
        declare.method(generic, scope.suffix, (t) => classNamed(of, t));
        scope.next = (t) => t.methods(generic, t.above(classNamed(of, t)));
        return of;
    }
    const splits = name && scope.suffix !== undefined && scope.parent.kind === "module" ? splitsOf(name) : [];
    for (const [generic, of] of splits) declare.method(generic, scope.suffix, (t) => classNamed(of, t));
    if (splits.length) declare.global(name, scope.suffix);
    return splits.find(([generic]) => BASE_GENERICS.has(generic))?.[1];
}

const literal = (_node, t) => t.literal();
const inner = (node, t) => t.of(node.namedChildren.at(-1));

export const r = {
    scopes: {
        call: (node) => (isClass(node) ? "class" : null),
        function_definition: "function",
        braced_expression: (node) => (OWN_ENVIRONMENT.test(calledName(callAround(node))) ? "block" : null),
        unary_operator: (node) => (operator(node) === "~" ? "block" : null),
    },
    names: new Set(["identifier"]),
    access: {
        extract_operator: ["lhs", (node) => field(node, isNew(node) ? "lhs" : "rhs")],
        namespace_operator: ["lhs", "rhs"],
    },
    calls: { call: "function" },
    carriers: { extract_operator: (node) => (isNew(node) ? field(node, "lhs") : null) },
    builtins: new Set([
        "c",
        "list",
        "invisible",
        "is.null",
        "library",
        "new.env",
        "paste",
        "paste0",
        "require",
        "R6Class",
        "setClass",
        "setGeneric",
        "setMethod",
        "source",
        "standardGeneric",
        "stop",
        "stopifnot",
        "structure",
        "UseMethod",
        "T",
        "F",
        "_",
    ]),
    isType: () => false,
    definitionOf(node) {
        if (calledName(node) === "setClass") return node;
        if (isMethodOf(node, "setMethod")) return callAround(node);
        return assignment(node.parent)?.value === node ||
            (node.type === "function_definition" && node.parent.type === "argument")
            ? node.parent
            : node;
    },
    nameOf: (node) => (assignment(node) ?? (calledName(node) === "setClass" ? null : assignment(node.parent)))?.name,
    resultOf: () => null,
    returned: (node) => returnedValues(field(node, "body")),
    given: (call, of, t) =>
        t.given(
            of,
            values(allArguments(call))
                .slice(0, 1)
                .map((one) => t.of(one)),
        ), // It decides which method of a generic function runs.
    visibleSpaces: () => [""],
    sharesVariables: true,
    definesInOrder: true,
    isLoadedWith: (path, other) => /(?:^|\/)R\/[^/]*$/.test(path) && posix.dirname(path) === posix.dirname(other),

    /** The files in `R/` are loaded for a whole project, and those with these names for their directory. */
    isVisible(from, to, repository) {
        const [, project] = /^(|.*\/)R\/[^]*$/.exec(to) ?? [],
            [, directory] = /^(|.*\/)(?:global|helper|setup)[^/]*$/.exec(to) ?? [];
        return (
            (project !== undefined && from.startsWith(project)) ||
            (directory !== undefined && from.startsWith(directory)) ||
            repository.runWith(from).has(to)
        );
    },

    declare: {
        call(node, declare) {
            const name = calledName(node),
                [first] = argumentsOf(node);
            if (isClass(node)) declareClass(node, declare);
            else if (name === "source" || name === "library" || name === "require") {
                const file = pathOf(first?.value),
                    of = textOf(first?.value) ?? first?.value.text;
                if (name === "source" ? file : of)
                    declare.star((t) => (name === "source" ? t.module(file, false) : t.package(of)));
                if (first?.value.type === "identifier") declare.label(first.value);
            } else if (READS_COLUMNS.test(name)) labelColumns(node, declare);
            else if (Object.hasOwn(CALLS, name)) CALLS[name](node, declare);
            else if ((BASE_GENERICS.has(name) || name === "show") && field(node, "function").type === "identifier") {
                const [{ value } = {}] = allArguments(node);
                declare.use(field(node, "function"), (t) =>
                    t.first([t.named(name, node.scope, node.startIndex, false, true), t.methods(name, t.of(value))]),
                );
            }
        },
        subset: (node, declare) => labelColumns(field(node, "arguments"), declare),
        namespace_operator: (node, declare) => declare.label(field(node, "lhs")),
        argument: (node, declare) => {
            if (field(node, "name")) declare.label(field(node, "name"));
        },
        binary_operator(node, declare) {
            const { name, value } = assignment(node) ?? {};
            if (!name && !/^%|\|>/.test(operator(node)))
                for (const operand of node.namedChildren) if (operand.type === "identifier") declare.label(operand);
            if (/^%.*%$/.test(operator(node)) && !PIPE.test(operator(node)))
                declare.use(field(node, "operator"), (t) =>
                    t.named(`\`${operator(node)}\``, node.scope, node.startIndex),
                );
            if (name?.type === "extract_operator" && /^(?:self|private|\.self)$/.test(field(name, "lhs").text))
                declare.field(field(name, "rhs").text, (t) => t.of(value));
            else if (name?.type === "call") declareReplacement(name, value, declare);
            if (name?.type !== "identifier") return;
            declare.label(name);
            // The scope of the value declares it.
            if (value.type === "function_definition" || (isClass(value) && isClassWithMembers(value))) return;
            const isData =
                    DATA.has(value.type) ||
                    (value.type === "call" && !isClass(value) && !MAKES_FUNCTION.test(calledName(value))),
                options = { after: node, isData };
            if (/<<-|->>/.test(operator(node))) declare.assign(name, (t) => t.of(value), options);
            else declare.variable(name, (t) => t.of(value), options);
        },
        function_definition(node, declare) {
            const of = declareMethod(node, declare);
            named(field(node, "parameters"))
                .filter((child) => child.type === "parameter")
                .forEach((parameter, i) => {
                    const { scope } = declare,
                        name = field(parameter, "name"),
                        collection = i === 0 && mappedBy(node),
                        value = field(parameter, "default");
                    declare.label(name);
                    // A default value is only read when the function runs, so it sees all parameters.
                    scope.bind(name.text, {
                        start: 0,
                        scope,
                        value: (t) =>
                            of && i === 0 ? instanceOf(of, t) : collection ? t.item(t.of(collection)) : t.of(value),
                    });
                });
        },
        unary_operator(node, declare) {
            const { scope } = declare,
                collection = operator(node) === "~" && mappedBy(node);
            if (collection)
                for (const name of [".x", "."])
                    scope.bind(name, { start: 0, scope, value: (t) => t.item(t.of(collection)) });
        },
        for_statement: (node, declare) =>
            declare.variable(field(node, "variable"), (t) => t.item(t.of(field(node, "sequence"))), { isData: true }),
    },

    terms: {
        ...Object.fromEntries(
            ["string", "float", "integer", "complex", "true", "false", "unary_operator"].map((type) => [type, literal]),
        ),
        extract_operator: (node, t) =>
            isNew(node)
                ? t.of(field(node, "lhs"))
                : t.get(t.of(field(node, "lhs")), textOf(field(node, "rhs")) ?? field(node, "rhs")?.text),
        namespace_operator: (node, t) => t.get(t.package(field(node, "lhs").text), field(node, "rhs")?.text),
        call: valueOfCall,
        subset: (node, t) => t.of(field(node, "function")),
        subset2(node, t) {
            const of = t.of(field(node, "function")),
                key = textOf(argumentsOf(node)[0]?.value);
            return key ? t.first([t.get(of, key), t.item(of)]) : t.item(of);
        },
        binary_operator(node, t) {
            const { value } = assignment(node) ?? {},
                right = field(node, "rhs");
            if (value) return t.of(value);
            if (operator(node) === "%||%") return t.any([t.of(field(node, "lhs")), t.of(right)]);
            return PIPE.test(operator(node))
                ? right.type === "call"
                    ? t.of(right)
                    : t.call(t.of(right), 1)
                : t.literal();
        },
        function_definition: (node, t) => t.definition(node),
        if_statement: (node, t) => t.any([t.of(field(node, "consequence")), t.of(field(node, "alternative"))]),
        braced_expression: inner,
        parenthesized_expression: inner,
    },
};

function valueOfCall(node, t) {
    const called = field(node, "function"),
        name = calledName(node),
        args = argumentsOf(node),
        given = values(allArguments(node));
    if (called.type === "return") return t.of(args[0]?.value);
    if (called.type === "extract_operator" && field(called, "rhs")?.text === "clone") return t.of(field(called, "lhs"));
    if (isClass(node)) return t.definition(node);
    if (name === "new") return t.exactly(instanceOf(textOf(argument(node, "Class", 0)), t));
    if (name === "structure")
        return t.classed(t.of(given[0]), instanceOf(textOf(strings(argument(node, "class"))[0]), t));
    if (name === "list") {
        const members = args.filter((one) => one.name).map((one) => [one.name, t.of(one.value)]),
            items = [t.any(values(args).map((value) => t.of(value)))];
        return t.with(members.length ? t.object(members) : t.literal(), items);
    }
    if (name === "c") return t.with(t.literal(), [t.any(values(args).map((value) => t.item(t.of(value))))]);
    if (MAPS_LIST.test(name)) return t.with(t.literal(), [t.call(t.of(given[1]), 1)]);
    if (MAPS_FUNCTION.test(name))
        return name === "Map" ? t.with(t.literal(), [t.call(t.of(given[0]), 1)]) : t.of(given[1]);
    if (RETURNS_FIRST.test(name)) return t.of(given[0]);
    return t.call(t.of(called), given.length);
}

/** `names(x) <- value` calls the function "names<-", and `class(x) <- "user"` gives `x` a class. */
function declareReplacement(call, value, declare) {
    const called = field(call, "function"),
        [{ value: of } = {}] = argumentsOf(call);
    if (called.type !== "identifier") return;
    declare.label(called);
    declare.use(called, (t) => t.named(`\`${called.text}<-\``, call.scope, call.startIndex));
    if (called.text === "class" && of?.type === "identifier" && strings(value).length)
        declare.variable(of, (t) => instanceOf(textOf(strings(value)[0]), t), { after: call.parent, isData: true });
}

/** The path in `source("a.R")` or `source(here::here("scripts", "a.R"))`. */
export function pathOf(node) {
    if (node?.type === "string") return textOf(node);
    return /^(?:file\.path|here)$/.test(calledName(node))
        ? values(argumentsOf(node)).map(textOf).filter(Boolean).join("/")
        : null;
}
