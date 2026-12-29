/** How Rust names, types and calls things. */
import { descendants } from "../extract/lang-helpers.js";
import { child, field, named, positionOf } from "./nodes.js";
import { always, COMMON_MEMBERS, each, element, elements, mapped, nothing, others, pairs, same } from "./outside.js";

const inner = (node, t) =>
    t.of(node.namedChildren.find((child) => child.type !== "mutable_specifier" && child.type !== "lifetime"));
const literal = (_node, t) => t.literal();
const typeArguments = (node) => named(field(node, "type_arguments")).filter(({ type }) => type !== "lifetime");
/** A name that starts with a capital is a type or a constant, never a variable. */
const isUpper = (text) => /^[A-Z]/.test(text);

/** A field can share its name with a method, so it is known as `.end`. Only `end()` means the method. */
const fieldName = ({ text }) => (/^\d/.test(text) ? text : `.${text}`);

/** Types with the members of what they hold. */
const WRAPPERS = /(?:^|::)(?:Arc|Box|Cow|Lazy|LazyLock|MutexGuard|Pin|Rc|Ref|RefMut|RwLockReadGuard|RwLockWriteGuard)$/;
const MAKES_WRAPPER = /(?:^|::)(?:Arc|Box|Cow|Pin|Rc)::new$/;
const MAKES_HOLDER = /^(?:Some|Ok)$|(?:^|::)(?:Cell|Mutex|OnceCell|OnceLock|RefCell|RwLock)::new$/;
/** Methods that a type mostly gets without a line of code, and that return the type itself. */
const KEEPS_TYPE = /(?:\.(?:as_mut|as_ref|borrow|borrow_mut|by_ref|clone|to_owned)|::(?:default|from|new))$/;
/** An `Option`, which `unwrap` opens. The guard of a lock and the entry of a map can also be the value itself. */
const opened = (value) => ({ ...elements(value), canBeElement: true });
/** The error of a `Result` comes before its value. See `generic_type`. */
const errorOf = ({ args }) => args.slice(0, -1);
/** What members of the standard library give beside the common names. */
const OUTSIDE_MEMBERS = {
    ...COMMON_MEMBERS,
    ...each(
        "borrow borrow_mut expect get_or_init get_or_try_init into_inner or_default or_insert or_insert_with swap_remove unwrap unwrap_or unwrap_or_default",
        element,
    ),
    ...each(
        "first first_mut get insert last last_mut lock max min ok peek peek_mut pop pop_back pop_front read write",
        opened,
    ),
    ...each("get_mut", (value) =>
        /^(?:Cell|Mutex|OnceCell|OnceLock|RefCell|RwLock)$/.test(value.name) ? element(value) : opened(value),
    ),
    ...each("find max_by max_by_key min_by min_by_key", (value) => ({ ...opened(value), takes: [element(value)] })),
    ...each("next next_back nth", (value) => ({ ...pairs(value), canBeElement: true })),
    ...each("values_mut", elements),
    ...each("drain into_iter iter iter_mut", pairs),
    ...each(
        "as_deref as_deref_mut by_ref chain cloned collect copied cycle default entry from fuse into_values new or peekable rev step_by take with_capacity",
        same,
    ),
    ...each("as_ref as_mut", (value) => (/^As(?:Ref|Mut)$/.test(value.name) ? element(value) : same(value))),
    ...each("and_then filter_map flat_map map", (value) => ({ ...others(), takes: [element(value)] })),
    ...each("and_modify filter inspect retain skip_while take_while", (value) => ({
        ...same(value),
        takes: [element(value)],
    })),
    ...each("all any for_each position rposition try_for_each", (value) => ({ ...nothing(), takes: [element(value)] })),
    ...each("expect_err unwrap_err", (value) => errorOf(value)[0] ?? null),
    ...each("map_err or_else", (value) => ({ ...same(value), takes: errorOf(value) })),
    ...each("unwrap_or_else", (value) => ({ ...element(value), takes: errorOf(value) })),
    ...each("contains_key is_empty is_err is_none is_ok is_some len", nothing),
};

/**
 * The arguments of a macro are plain tokens to the parser. Mostly they are expressions, so `assert!(a.b())` is read as
 * the call `assertǃ(a.b())`, with a letter that looks like "!", and `vec![a, b]` as the array `[a, b]`.
 */
const MACRO_MARK = "\u01c3";
const MACRO_CALL =
    /\/\/.*|\/\*[^]*?\*\/|\b[bc]?r(#*)"[^]*?"\1|"(?:\\[^]|[^"\\])*"|'(?:\\[^']+|[^'\\])'|\b(?!include!)(\w+)!(?=\s*([([]))/g;

const FIRST_CALL = new RegExp(MACRO_CALL.source);
const asCall = (all, _hashes, name, bracket) =>
    !name ? all : bracket === "[" ? " ".repeat(all.length) : name + MACRO_MARK;

/** Parses with macro calls as calls, except for the macros whose arguments turn out not to be expressions. */
export function parseMacroCalls(parse, source) {
    const root = parse(source.replace(MACRO_CALL, asCall));
    return parseMacros(parse, (root?.hasError && parse(source)) || root);
}

/**
 * Reads each macro that is left in the tree by itself: those between items or in braces, and all when one was no call.
 */
function parseMacros(parse, root) {
    for (const node of descendants(root, "macro_invocation")) {
        const { startIndex, endIndex, parent } = node,
            text = `${node.text.replace(/^([\w:]*!\s*)\{([^]*)\}$/, "$1($2)")};`;
        let call = parse(text.replace(MACRO_CALL, asCall));
        if (call?.hasError) call = parse(text.replace(FIRST_CALL, asCall));
        const value = call?.hasError ? null : call?.namedChildren[0]?.namedChildren[0];
        if (!value || value.parent.type !== "expression_statement" || value.type === "macro_invocation") continue;
        parseMacros(parse, call);
        root.tree.source =
            root.tree.source.slice(0, startIndex) + call.tree.source.slice(0, -1) + root.tree.source.slice(endIndex);
        parent.children[parent.children.indexOf(node)] = move(value, parent, startIndex);
        parent.named = null;
    }
    return root;
}

/** Puts a node into the tree of another one, `by` characters further on. */
function move(node, parent, by) {
    Object.assign(node, { parent, tree: parent.tree, startIndex: node.startIndex + by, endIndex: node.endIndex + by });
    for (const child of node.children) move(child, node, by);
    return node;
}

/** The types among the arguments of a macro that are no expressions, without those that it defines. */
function typesIn(tree) {
    return tree.children.flatMap((one, i, { [i - 1]: before }) => {
        if (one.type === "token_tree") return before?.type === "#" ? [] : typesIn(one);
        return one.type === "identifier" &&
            isUpper(one.text) &&
            !/^(?:::|\.|const|enum|ref|static|struct|trait|type)$/.test(before?.text)
            ? [one]
            : [];
    });
}

const moduleScope = (scope) => scope.closest((s) => s.kind === "module");

/** What `super` names so many `steps` further out: a module of this file, or the file around it. */
function outerModule(scope, t, steps = 0) {
    let outside = 0;
    for (scope = moduleScope(scope); steps > 0; steps--) {
        if (scope.parent) scope = moduleScope(scope.parent);
        else outside++;
    }
    return outside ? t.module(Array(outside).fill("super").join("::")) : t.def(scope.suffix);
}

/** `name` in a path. Without a path, as in `::serde`, it is a crate. Preserves outside type names like `io::Error`. */
function within(path, name, t) {
    const got = path ? t.get(t.of(path), name) : t.module(name);
    const last = path?.text.split("::").at(-1);
    return path && isUpper(name) && !isUpper(last) && !/^(?:crate|self|super)\b/.test(path.text)
        ? t.otherwise(got, t.literal(name))
        : got;
}

const stepsOf = (path) =>
    path
        ? path.text
              .split("::")
              .map((step) => step.trim())
              .filter(Boolean)
        : [];

/** The paths in `a::{self, b as c, d::*}`: the steps, the name that it gets, and whether it stands for all names. */
export function pathsIn(node, prefix = [], as = null) {
    switch (node?.type) {
        case "scoped_use_list":
            return named(field(node, "list")).flatMap((one) =>
                pathsIn(one, [...prefix, ...stepsOf(field(node, "path"))]),
            );
        case "use_list":
            return node.namedChildren.flatMap((one) => pathsIn(one, prefix));
        case "use_as_clause":
            return pathsIn(field(node, "path"), prefix, field(node, "alias").text);
        case "use_wildcard":
            return [{ steps: [...prefix, ...stepsOf(node.namedChildren[0])], star: true }];
        case "self":
            return [{ steps: prefix, as }];
        case "scoped_identifier":
        case "identifier":
        case "crate":
        case "super":
            return [{ steps: [...prefix, ...stepsOf(node)], as }];
        default:
            return [];
    }
}

/** What a path in a `use` names. Its start never means the name that the same `use` declares. */
function pathInUse(steps, use, t) {
    const { scope } = use,
        names = steps.filter((step) => !/^(?:crate|self|super)$/.test(step)),
        [first] = names;
    const from = (start, rest = names) => rest.reduce((of, name) => t.get(of, name), start);
    if (steps[0] === "crate") return from(t.module("crate"));
    if (steps[0] !== first) return from(outerModule(scope, t, steps.filter((step) => step === "super").length));
    const known = t.lookup(first, scope, use.startIndex, { isType: names.length > 1 });
    return from(
        known && known.use !== use ? t.bound(known) : t.module(rust.rootModule(first) ?? first),
        names.slice(1),
    );
}

function declareUse(use, declare) {
    for (const { steps, as, star } of pathsIn(field(use, "argument"))) {
        const { scope } = declare,
            name = as ?? steps.at(-1),
            value = (t) => pathInUse(steps, use, t);
        if (star) declare.star(value);
        else if (name !== "_") scope.bind(name, { start: 0, scope, value, use, isAlias: true });
    }
}

/**
 * Binds the names in a pattern to their part of the value. `after` is the last node that still sees the names before.
 */
function bind(pattern, value, declare, options) {
    const each = (parts, of = () => value) => {
        for (const part of parts) bind(part, of(positionOf(part)), declare, options);
    };
    switch (pattern?.type) {
        case "identifier":
        case "shorthand_field_identifier":
            if (!isUpper(pattern.text)) declare.variable(pattern, value, options);
            break;
        case "match_pattern":
            bind(pattern.namedChildren[0], value, declare, options);
            break;
        case "ref_pattern":
        case "mut_pattern":
        case "reference_pattern":
        case "or_pattern":
        case "captured_pattern":
            each(named(pattern));
            break;
        case "slice_pattern":
            each(named(pattern), () => (t) => t.item(value(t)));
            break;
        case "tuple_pattern":
            each(named(pattern), (i) => (t) => t.at(value(t), i));
            break;
        case "tuple_struct_pattern": {
            const [type, ...parts] = named(pattern);
            if (/^(?:Err|Ok|Some)$/.test(type.text))
                each(parts, () => (t) => t.call(t.get(value(t), type.text === "Err" ? "unwrap_err" : "unwrap")));
            else {
                const variant = type.type === "scoped_identifier" ? field(type, "name")?.text : null;
                each(
                    parts,
                    (i) => (t) =>
                        t.parameter(variant ? t.otherwise(t.get(value(t), variant), t.of(type)) : t.of(type), i),
                );
            }
            break;
        }
        case "struct_pattern": {
            const type = field(pattern, "type"),
                variant = /^scoped_(?:type_)?identifier$/.test(type?.type) ? field(type, "name")?.text : null;
            for (const part of named(pattern).slice(1)) {
                const name = field(part, "name");
                if (name)
                    bind(
                        field(part, "pattern") ?? name,
                        (t) =>
                            t.get(
                                variant
                                    ? t.otherwise(t.get(value(t), variant), t.of(type))
                                    : t.otherwise(value(t), t.of(type)),
                                fieldName(name),
                            ),
                        declare,
                        options,
                    );
            }
            break;
        }
    }
}

/** The name in `fmt::Display`, `Boxed<T>` or `&Point`. */
function nameIn(type) {
    const inside = field(type, "name") ?? field(type, "type");
    return inside ? nameIn(inside) : type;
}

/** The function type that is asked for where a closure is written: `run(|request| …)`. */
function closureParameter(closure, at, t) {
    const { parent } = closure;
    if (parent.type === "arguments")
        return t.parameter(t.of(field(parent.parent, "function")), parent.namedChildren.indexOf(closure), at);
    return parent.type === "let_declaration" ? t.parameter(t.type(field(parent, "type")), at) : null;
}

/** What a type parameter must implement, beside its name or after `where`. */
function boundOf(parameter, t) {
    const { text } = field(parameter, "name"),
        where = parameter.parent.parent?.namedChildren.find((c) => c.type === "where_clause");
    const later = named(where).filter((c) => field(c, "left")?.text === text);
    return t.any([parameter, ...later].flatMap((of) => named(field(of, "bounds"))).map((bound) => t.of(bound)));
}

function declareVariant(node, declare) {
    const body = field(node, "body"),
        { scope } = declare;
    const types = named(body).filter((c) => c.fieldName === "type"),
        fields = named(body).filter((c) => c.type === "field_declaration");
    declare.label(field(node, "name"));
    declare.field(field(node, "name").text, (t) => {
        if (fields.length) return t.object(fields.map((c) => [fieldName(field(c, "name")), t.type(field(c, "type"))]));
        return types.length
            ? t.function(
                  types.map((type) => t.of(type)),
                  t.self(scope),
              )
            : t.self(scope);
    });
}

function block(node, t) {
    const last = named(node).at(-1);
    if (last?.type === "expression_statement") return last.text.endsWith(";") ? null : inner(last, t);
    return last && last.type !== "let_declaration" ? t.of(last) : null;
}

export const rust = {
    scopes: {
        function_item: "function",
        function_signature_item: "function",
        closure_expression: "function",
        struct_item: "class",
        union_item: "class",
        enum_item: "class",
        trait_item: "class",
        type_item: "class",
        impl_item: "class",
        mod_item: "module",
        block: "block",
        match_arm: "block",
        if_expression: "block",
        while_expression: "block",
        for_expression: "block",
    },
    names: new Set(["identifier", "type_identifier"]),
    access: {
        field_expression: ["value", "field"],
        scoped_identifier: ["path", "name"],
        scoped_type_identifier: ["path", "name"],
    },
    calls: { call_expression: "function" },
    carriers: { generic_function: "function" },
    skip: new Set([
        "use_declaration",
        "extern_crate_declaration",
        "macro_rule",
        "attribute_item",
        "inner_attribute_item",
        "token_tree",
    ]),
    builtins: new Set(),
    isTypeName: (node) => node.type === "type_identifier" || node.fieldName === "path",
    outsideMembers: OUTSIDE_MEMBERS,
    outsideTypes: {},
    argumentsOf: (call) => named(field(call, "arguments")),
    choosesByTypes: true,
    replacesByName: true,
    /**
     * What a module has for itself can also be used in the modules below it, and with `pub(super)` in all of the one
     * around it.
     */
    seesMember(from, { path, exported, signature, kind }) {
        const module = path.replace(/(?:\/(?:lib|main|mod))?\.rs$/, "/"),
            isOuter = /^pub\(super\)/.test(signature);
        return (
            kind !== "method" ||
            (exported && !isOuter) ||
            from === path ||
            from.startsWith(isOuter ? module.replace(/[^/]+\/$/, "") : module)
        );
    },
    replaces: (node) => (field(node.parent.parent, "trait") ? "interface" : "nothing"),
    isType: (node) =>
        (node.fieldName === "type" && !/struct_pattern$/.test(node.parent.type)) ||
        node.fieldName === "return_type" ||
        node.type === "type_parameters" ||
        node.type === "where_clause",
    resultOf: (node) => field(node, "return_type"),
    returned: (node) => (node.type === "closure_expression" ? [field(node, "body")] : []),

    /** A path can start with a crate of the workspace, or a module beside the file, that nothing else declares. */
    rootModule: (name) =>
        /^(?!(?:bool|char|f\d+|[iu](?:\d+|size)|str)$)[a-z_]\w*$/.test(name) ? `${name}::self` : null,
    isModuleTree: true,
    macroName: (name) => (name.endsWith(MACRO_MARK) ? name.slice(0, -1) : null),

    declare: {
        use_declaration: declareUse,
        extern_crate_declaration(node, declare) {
            const { scope } = declare,
                name = field(node, "name").text;
            scope.bind((field(node, "alias") ?? field(node, "name")).text, {
                start: 0,
                scope,
                isAlias: true,
                value: (t) => t.name(name),
            });
        },
        macro_definition(node, declare) {
            const { scope } = declare,
                name = field(node, "name");
            declare.label(name);
            scope.bind(name.text + MACRO_MARK, {
                start: node.endIndex,
                end: Infinity,
                scope,
                isDefinition: true,
                suffix: declare.suffixOf(node),
            });
            if (/#\[\s*macro_export/.test(attributesOf(node))) declare.share((t) => t.def(declare.suffixOf(node)));
        },
        macro_invocation(node, declare) {
            const macro = field(node, "macro"),
                name = field(macro, "name") ?? macro,
                called = name.text + MACRO_MARK;
            declare.label(name);
            declare.use(
                name,
                (t) =>
                    name === macro
                        ? t.named(called, node.scope, node.startIndex, false, true)
                        : within(field(macro, "path"), called, t),
                { count: 0 },
            );
            for (const one of node.children.at(-1).children) {
                const suffix = declare.collector.definitions.byName.get(one);
                if (suffix)
                    declare.scope.bind(one.text, { start: 0, scope: declare.scope, isDefinition: true, suffix });
            }
            for (const type of typesIn(node))
                declare.use(type, (t) => t.guess(t.named(type.text, node.scope, type.startIndex)), { count: 0 });
        },
        mod_item(node, declare) {
            if (/#\[\s*macro_use/.test(attributesOf(node))) declare.share((t) => t.def(declare.suffixOf(node)));
            if (field(node, "body")) {
                declare.namespace(declare.suffixOf(node));
                return;
            }
            const path = modulePath(node),
                outer = [];
            for (let scope = moduleScope(declare.scope.parent); scope.parent; scope = moduleScope(scope.parent))
                outer.unshift(field(scope.node, "name").text);
            declare.alias((t) => t.module(path ?? ["self", ...outer, field(node, "name").text, "self"].join("::")));
        },
        impl_item(node, declare) {
            const { scope } = declare,
                type = field(node, "type"),
                trait = field(node, "trait"),
                self = (t) => t.of(type);
            const target = /\bDeref$/.test(trait?.text) ? child(field(node, "body"), "type_item") : null;
            scope.self = (t) => t.type(type);
            declareSelf(scope);
            declare.reopen(nameIn(type));
            if (trait) declare.label(nameIn(trait));
            if (trait) declare.implement(trait, self, (t) => t.of(trait));
            if (target) declare.implement(target, self, (t) => t.of(field(target, "type")), null);
            const parameters = named(field(node, "type_parameters"));
            typeArguments(type).forEach((argument, i) => {
                const parameter = parameters.find((one) => field(one, "name")?.text === argument.text);
                if (parameter)
                    scope.bind(argument.text, {
                        start: 0,
                        scope,
                        isTypeParameter: true,
                        value: (t) => t.param(i, boundOf(parameter, t)),
                    });
            });
        },
        trait_item(node, declare) {
            declareSelf(declare.scope);
            for (const bound of named(field(node, "bounds")))
                if (bound.type !== "lifetime") declare.parent(bound, (t) => t.of(bound));
        },
        function_item(node, declare) {
            const type = node.parent.parent?.type === "impl_item" ? field(node.parent.parent, "type") : null;
            if (type) declare.home((t) => t.of(type));
        },
        type_parameter(node, declare) {
            const isKnown = declare.scope.names.get(field(node, "name").text)?.some((b) => b.isTypeParameter);
            if (isKnown) declare.label(field(node, "name"));
            else declare.typeParameter(field(node, "name"), (t) => boundOf(node, t));
        },
        const_parameter: (node, declare) => declare.typeParameter(field(node, "name")),
        parameter(node, declare) {
            const pattern = field(node, "pattern"),
                type = field(node, "type");
            if (/^(?:closure_)?parameters$/.test(node.parent.type) && pattern.text !== "self")
                declare.parameter(null, (t) => t.type(type));
            bind(pattern, (t) => t.type(type), declare, { isTyped: true });
        },
        closure_parameters(node, declare) {
            node.namedChildren.forEach((pattern, i) => {
                if (pattern.type !== "parameter")
                    bind(pattern, (t) => closureParameter(node.parent, i, t), declare, { isTyped: true });
            });
        },
        let_declaration(node, declare) {
            const type = field(node, "type"),
                value = field(node, "value");
            bind(field(node, "pattern"), (t) => (type ? t.type(type) : t.of(value)), declare, {
                isTyped: Boolean(type),
                after: node,
            });
        },
        let_condition: (node, declare) =>
            bind(field(node, "pattern"), (t) => t.of(field(node, "value")), declare, { after: node }),
        for_expression: (node, declare) =>
            bind(field(node, "pattern"), (t) => t.item(t.of(field(node, "value")), "pair"), declare, {
                after: field(node, "value"),
            }),
        match_arm: (node, declare) =>
            bind(field(node, "pattern"), (t) => t.of(field(node.parent.parent, "value")), declare),
        assignment_expression(node, declare) {
            const left = field(node, "left");
            if (left.type === "identifier") declare.assign(left, (t) => t.of(field(node, "right")), { after: node });
        },
        field_declaration(node, declare) {
            if (node.parent.parent.type !== "enum_variant")
                declare.field(fieldName(field(node, "name")), (t) => t.type(field(node, "type")));
        },
        struct_item(node, declare) {
            const body = field(node, "body"),
                { scope } = declare;
            if (body?.type !== "ordered_field_declaration_list") return;
            const types = body.childrenForFieldName("type");
            types.forEach((type, i) => declare.field(String(i), (t) => t.type(type)));
            declare.signature(scope, (t) =>
                t.function(
                    types.map((type) => t.of(type)),
                    t.self(scope),
                ),
            );
        },
        enum_variant: declareVariant,
        associated_type: (node, declare) =>
            declare.field(field(node, "name").text, (t) => t.instance(boundOf(node, t))),
        type_binding: (node, declare) => declare.label(field(node, "name")), // `Item` in `Iterator<Item = User>`.
        type_item: (node, declare) => declare.alias((t) => t.of(field(node, "type"))),
        ...always("const_item static_item", (node, declare) => {
            const implType = node.parent?.parent?.type === "impl_item" ? field(node.parent.parent, "type") : null;
            if (implType) declare.homeOf(node, (t) => t.of(implType));
            declare.variable(field(node, "name"), (t) => t.type(field(node, "type")), { isTyped: true });
        }),
    },

    terms: {
        ...always(
            "function_item function_signature_item closure_expression struct_item enum_item trait_item",
            (node, t) => t.definition(node),
        ),
        ...always(
            "reference_type pointer_type dynamic_type abstract_type removed_trait_bound higher_ranked_trait_bound",
            inner,
        ),
        ...always(
            "parenthesized_expression await_expression reference_expression unary_expression unsafe_block async_block else_clause",
            inner,
        ),
        ...always(
            "char_literal boolean_literal integer_literal float_literal binary_expression range_expression macro_invocation",
            literal,
        ),
        ...always("unit_type unit_expression never_type", literal),
        ...always("string_literal raw_string_literal", (node, t) => t.literal(/^b/.test(node.text) ? "[]" : "str")),
        ...always("array_type array_expression", (node, t) =>
            t.with(t.literal("[]"), node.namedChildren[0] ? [inner(node, t)] : []),
        ),
        ...always("tuple_type tuple_expression", (node, t) => {
            const isGrouped = node.namedChildren.length === 1 && /[^,\s]\s*\)$/.test(node.text);
            return isGrouped ? inner(node, t) : t.tuple(node.namedChildren.map((part) => t.of(part)));
        }),
        primitive_type: (node, t) => t.literal(node.text),
        crate: (_node, t) => t.module("crate"),
        super: (node, t) => outerModule(node.scope, t, 1),
        self: (node, t) =>
            node.parent.type === "field_expression" || node.fieldName !== "path"
                ? t.self(node.scope)
                : outerModule(node.scope, t),
        field_expression: (node, t) =>
            t.get(
                t.of(field(node, "value")),
                t.callOf(node) ? field(node, "field").text : fieldName(field(node, "field")),
            ),
        scoped_identifier: (node, t) =>
            /^(?:super::)*super$/.test(node.text)
                ? outerModule(node.scope, t, node.text.split("::").length)
                : within(field(node, "path"), field(node, "name").text, t),
        scoped_type_identifier: (node, t) => within(field(node, "path"), field(node, "name").text, t),
        ...always("generic_type generic_type_with_turbofish", (node, t) => {
            const type = field(node, "type");
            const args = typeArguments(node).map((one) =>
                one.type === "integer_literal" ? t.literal(one.text) : t.of(one),
            );
            if (WRAPPERS.test(type.text)) return args[0];
            // The last argument is what a holder gives, so the error of a `Result` comes first.
            return t.with(t.of(type), args, /Result$/.test(type.text));
        }),
        /** `parse::<User>()` gives something with a user, and `collect::<Vec<_>>()` the same elements as before. */
        generic_function(node, t) {
            const called = t.of(field(node, "function"));
            return /\bcollect::/.test(node.text)
                ? called
                : t.with(
                      called,
                      typeArguments(node).map((type) => t.of(type)),
                  );
        },
        type_binding: (node, t) => t.of(field(node, "type")),
        bounded_type: (node, t) => t.any(node.namedChildren.map((type) => t.of(type))),
        function_type: (node, t) =>
            t.function(
                named(field(node, "parameters")).map((type) => t.of(type)),
                t.type(field(node, "return_type")),
            ),
        type_cast_expression: (node, t) => t.type(field(node, "type")),
        try_expression: (node, t) => t.item(inner(node, t)),
        index_expression: (node, t) =>
            node.namedChildren[1]?.type === "range_expression" ? inner(node, t) : t.item(inner(node, t)),
        struct_expression(node, t) {
            const name = field(node, "name"),
                path = field(name, "path");
            return t.type(path && isUpper(path.text.split("::").at(-1)) ? path : name);
        },
        call_expression(node, t) {
            const called = field(node, "function"),
                args = named(field(node, "arguments"));
            if (args.length && MAKES_WRAPPER.test(called.text)) return t.of(args[0]);
            if (called.type === "field_expression" && field(called, "field").text === "enumerate")
                return t.with(t.literal(), [t.tuple([t.literal(), t.item(t.of(field(called, "value")))])]);
            if (args.length && MAKES_HOLDER.test(called.text)) return t.with(t.literal(), [t.of(args[0])]);
            const result = mapped(
                t.call(t.calledWith(t.of(called), node), args.length),
                field(called, "field")?.text,
                args[0],
                t,
            );
            const of = KEEPS_TYPE.test(called.text) && (field(called, "value") ?? field(called, "path"));
            return of ? t.otherwise(result, t.type(of)) : result;
        },
        block,
        if_expression: (node, t) => t.any([t.of(field(node, "consequence")), t.of(field(node, "alternative"))]),
        match_expression: (node, t) => t.any(named(field(node, "body")).map((arm) => t.of(field(arm, "value")))),
    },
};

function declareSelf(scope) {
    scope.bind("Self", { start: 0, scope, isTypeParameter: true, value: (t) => t.self(scope) });
}

/** The attributes above an item, one per line. */
function attributesOf(node) {
    const above = node.previousNamedSibling;
    return above?.type === "attribute_item" ? `${above.text}\n${attributesOf(above)}` : "";
}

/** The file in `#[path = "file.rs"]` above a module. */
export function modulePath(node) {
    const [, path] = /^#\[\s*path\s*=\s*"([^"]+)"/m.exec(attributesOf(node)) ?? [];
    return path && !path.startsWith(".") ? `./${path}` : (path ?? null);
}
