/** How Ruby names, types and calls things. */
import { isTestPath } from "../../util/paths.js";
import { USE } from "./collect.js";
import { field, inner, named } from "./nodes.js";
import { always, COMMON_MEMBERS, each, element, elements, listOf, nothing, pairs, parts, same } from "./outside.js";

/** The classes of the language that a project can add methods to. */
const CORE =
    "Array BasicObject Class Comparable Data Date DateTime Dir Enumerable Enumerator Exception FalseClass File Float Hash IO Integer Kernel MatchData Math Method Module NilClass Numeric Object Proc Process Range Rational Regexp Set StandardError String Struct Symbol Thread Time TrueClass";
/** Methods that are used like keywords. */
const KEYWORDS =
    "alias_method attr_accessor attr_reader attr_writer autoload block_given? define_method extend include lambda loop module_function prepend private private_class_method private_constant proc protected public raise require require_relative";
/** Methods that every object has and that return the object itself. */
const KEEPS_OBJECT = /^(?:clone|dup|freeze|itself|tap)$/;
/** Methods of a collection that return what the block makes of its elements. */
const MAPS = /^(?:collect|collect_concat|each_with_object|filter_map|flat_map|map|sum|to_h)$/;
const REDUCES = /^(?:inject|reduce)$/;
/** Methods that put a value into a collection. */
const ADDS = /^(?:add|append|prepend|push|unshift)$/;
/** Methods and operators that give nothing of what a collection holds. */
const NO_ELEMENTS = "count hash index inspect join keys length size to_s == === != =~ !~ < <= > >= <=>";
const SENDS = /^(?:method|instance_method|__send__|public_send|send)$/;
const CLASS_NAME = /(?:^|::)[A-Z]\w*[a-z]\w*$/;
const isConstant = (name) => /^[A-Z]/.test(name);
const isMethod = (node) => node.type === "method" || node.type === "singleton_method";
const isAssigned = (node) => node.fieldName === "left" && node.parent.type === "assignment";
const isSymbol = (node) => node?.type === "simple_symbol";
const symbolName = (node) => node.text.slice(1).replace(/^"|"$/g, "");
/** The symbols in a list of arguments, also those in `if: :paid?` or `unless: [:sent?, :paid?]`. */
const symbolsIn = (nodes) =>
    nodes.flatMap((node) =>
        isSymbol(node)
            ? node
            : node.type === "pair"
              ? symbolsIn([field(node, "value")])
              : node.type === "array"
                ? symbolsIn(named(node))
                : [],
    );
const argumentsOf = (call) => named(field(call, "arguments"));
/** The name of the called method, which is `call` for `format.(text)`. */
const methodName = (call) => field(call, "method")?.text ?? (field(call, "receiver") ? "call" : undefined);
const methodAround = (scope) => scope.closest((s) => s.node && isMethod(s.node));

const literal = (name) => (_node, t) => t.literal(name);
const collection = (t, name, element) =>
    element == null ? t.literal(name) : t.with(t.literal(name), [t.itself(element)]);
const list = (t, element) => collection(t, "Array", element);

/** Whether a name is that of a local variable, and so no call. */
function isVariable(name, scope, t) {
    const known = t.lookup(name.text, scope, name.startIndex);
    return Boolean(known) && known.suffix === undefined;
}

/** The class of `self` in a method, which can be a subclass of the one around it. */
function classOf(scope, t) {
    const suffix = scope.enclosingClass?.suffix;
    return suffix === undefined ? null : t.add(["self", suffix, 1]);
}

/** Whether a block is the body of a class without a name, as in `Row = Struct.new(:width) do … end`. */
const isClassBody = ({ parent: call }) =>
    methodName(call) === "new" && /^(?:Class|Module|Struct)$/.test(field(call, "receiver")?.text);
const blockScope = (node) => (isClassBody(node) ? "class" : "block");
const membersOf = (scope, t) =>
    t.object(
        [...scope.names]
            .filter(([, [{ isDefinition }]]) => isDefinition)
            .map(([name, [{ suffix }]]) => [name, t.def(suffix)]),
    );

/** The value of the last expression, which is the result of the whole. */
const last = (node, t) =>
    t.of(named(node).findLast((child) => !/^(?:empty_statement|ensure|heredoc_body|rescue|else)$/.test(child.type)));
/** The values of the branches. */
const either =
    (...fields) =>
    (node, t) =>
        t.any(fields.flatMap((name) => node.childrenForFieldName(name)).map((branch) => t.of(branch)));

/** The method of the parents with the same name. */
function superMethod(node, t) {
    const method = methodAround(node.scope);
    return method && t.get(t.super(node.scope), field(method.node, "name").text);
}

/** What `super` gives. Above the own `new` of a class is the one that makes the object. */
function superValue(node, t) {
    const result = t.call(t.called(node)),
        method = methodAround(node.scope)?.node;
    return ruby.isStatic(method) && field(method, "name").text === "new"
        ? t.first([result, t.instance(t.self(node.scope))])
        : result;
}

/** An operator is a method of what is on its left. Without one for `!=`, the opposite of `==` counts. */
function declareOperator(node, declare, of, name) {
    if (!/^(?:&&|\|\||and|or)$/.test(name))
        declare.use(field(node, "operator"), (t) => t.get(t.of(of), name.replace(/^!/, "=")), { count: 1 });
}

/** What `reduce` starts with: its argument, or else the first element. */
const started = (call, t) =>
    argumentsOf(call).length ? t.of(argumentsOf(call)[0]) : t.item(t.of(field(call, "receiver")), "pair");

/** What a call gives to parameter `i` of its block. For one such as `(id, user)`, the `part` of a hash is a "pair". */
function blockParameter(call, i, t, part) {
    const receiver = field(call, "receiver"),
        name = methodName(call),
        [argument] = argumentsOf(call);
    if (receiver && /^(?:tap|then|yield_self)$/.test(name)) return t.of(receiver);
    if (receiver && name === "new") return t.parameter(t.get(t.instance(t.of(receiver)), "initialize"), 0, i);
    if (name === "each_with_object" && i === 1) return t.of(argument);
    if (receiver && REDUCES.test(name) && i === 0) return started(call, t);
    if (receiver && /^each_(?:cons|slice)$/.test(name) && i === 0) return t.item(t.called(call));
    const given = t.parameter(t.called(call), 0, i);
    if (!receiver || CLASS_NAME.test(receiver.text)) return given;
    const isWhole = i === 0 && (/_with_/.test(name) || named(field(field(call, "block"), "parameters")).length < 2);
    return t.otherwise(given, isWhole ? t.item(t.of(receiver), part) : t.at(t.item(t.of(receiver), "pair"), i));
}

/** Notes what a method gives to its block, as the only parameter that counts. */
function declareYield(scope, value) {
    const method = methodAround(scope);
    if (method && !method.params.length) method.params.push(value);
}

function declareParameters(node, declare, valueOf = () => () => null) {
    named(node).forEach((parameter, i) => {
        if (parameter.type === "destructured_parameter")
            named(parameter).forEach((part, j) => declare.variable(part, (t) => t.at(valueOf(i, "pair")(t), j)));
        else {
            const name = parameter.type === "identifier" ? parameter : field(parameter, "name"),
                value = field(parameter, "value");
            declare.variable(name, (t) => (value ? t.of(value) : valueOf(i)(t)));
        }
    });
}

/** All values that the code puts into what a variable holds. */
function valuesAdded({ text }, { scope }) {
    const added = (((/^@/.test(text) ? scope.enclosingClass : scope.enclosingFunction) ?? scope).added ??= new Map());
    return added.get(text) ?? added.set(text, []).get(text);
}

/** An array, a hash or a set that is made here also has the elements that it gets later. */
function filled(value, variable, declare) {
    const added = valuesAdded(variable, declare);
    return (t) => {
        const of = t.of(value),
            [op, name, types = []] = t.list[of] ?? [];
        if (op !== "with" && (op !== "literal" || !/^(?:Array|Hash|Set)$/.test(name))) return of;
        const element = t.any([types.at(-1), ...added.map((one) => t.itself(t.of(one)))]);
        return element === null ? of : t.with(op === "with" ? name : of, [...types.slice(0, -1), element]);
    };
}

/** Binds what is on the left of `=` to its part of the value. */
function assign(target, value, node, declare) {
    switch (target.type) {
        case "identifier":
            if (isVariable(target, declare.scope, declare.collector)) declare.assign(target, value, { after: node });
            else declare.variable(target, value, { after: node });
            break;
        case "instance_variable":
        case "class_variable":
            declare.field(target.text, value);
            break;
        case "constant":
            declare.label(target);
            if (declare.scope.enclosingClass) declare.field(target.text, value);
            else declare.imported(target.text, value);
            break;
        case "left_assignment_list":
        case "destructured_left_assignment":
            named(target).forEach((part, i) => assign(part, (t) => t.at(value(t), i), node, declare));
            break;
    }
}

/** In this part of the code the variable is known to be of a type, as after `when User`. */
function narrow(variable, types, part, declare) {
    if (variable?.type !== "identifier" || !part || !types.length) return;
    if (isVariable(variable, declare.scope, declare.collector))
        declare.narrow(variable.text, (t) => t.any(types.map((type) => t.type(type))), part);
}

/** The module in `include Loggable`. It can't be one that the class only has through the same mixins. */
function mixin(node, t) {
    if (node.type === "scope_resolution" && field(node, "scope"))
        return t.get(mixin(field(node, "scope"), t), field(node, "name").text);
    if (node.type !== "constant") return t.of(node);
    const places = [];
    for (let around = node.scope.enclosingClass; around; around = around.parent.enclosingClass)
        places.push(t.name(node.text, false, around.fullName));
    return t.first([...places, t.name(node.text)]);
}

/** The mixins of a class come before its parent class, the last one first. */
function declareParents(node, declare) {
    const calls = named(field(node, "body")).flatMap((child) =>
        child.type === "singleton_class"
            ? named(field(child, "body")).map((inside) => [inside, "metatypes"])
            : [[child, "parents"]],
    );
    for (const [call, role] of calls.reverse()) {
        const name = call.type === "call" && !field(call, "receiver") ? methodName(call) : call.text;
        if (name === "module_function") declare.parent(call, (t) => t.class(call.scope), null, "metatypes");
        if (!/^(?:include|extend|prepend)$/.test(name)) continue;
        for (const module of argumentsOf(call)) {
            const value = (t) => mixin(module, t);
            if (module.text === "ActiveSupport::Concern")
                declare.parent(module, (t) => t.get(t.class(call.scope), "ClassMethods"), null, "userMetatypes");
            declare.parent(
                module,
                value,
                USE.IMPLEMENTS,
                name === "extend" ? "metatypes" : name === "prepend" ? "wrappers" : role,
            );
            // `super` in a prepended module goes on with the class.
            if (name === "prepend") declare.implement(module, value, (t) => t.class(call.scope), null);
        }
    }
    const superclass = field(node, "superclass")?.namedChildren[0],
        outside = declare.scope.parent;
    if (superclass)
        declare.parent(superclass, (t) => (superclass.type === "self" ? t.self(outside) : t.of(superclass)));
}

/** What a module gives to the classes that include it: `base.extend(ClassMethods)` in `self.included(base)`. */
function declareExtension(call, declare) {
    const method = methodAround(declare.scope)?.node,
        [base] = named(field(method, "parameters"));
    if (
        method?.type !== "singleton_method" ||
        field(method, "name").text !== "included" ||
        base?.text !== field(call, "receiver")?.text
    )
        return;
    for (const module of argumentsOf(call)) declare.parent(module, (t) => mixin(module, t), null, "userMetatypes");
}

function declareClass(node, declare) {
    const name = field(node, "name");
    declare.fullName(name.text.replace(/^::/, "").replaceAll("::", "."));
    if (name.type === "scope_resolution") declare.label(field(name, "name"));
    if (!field(node, "body")) declare.scope.bodyStart = node.endIndex; // `class NotFound < StandardError; end`
    declareParents(node, declare);
}

function declareClassBody(node, declare) {
    if (isClassBody(node)) declare.scope.self = (t) => membersOf(node.opens, t);
}

/** What decides where a method belongs. */
function holderOf(node) {
    while (node && !/^(?:singleton_method|singleton_class|class|module)$/.test(node.type) && !isForClasses(node))
        node = node.parent;
    return node;
}
/** `class_methods do … end` in a module of Rails has what the classes that include it have themselves. */
const isForClasses = (node) => node?.type === "call" && methodName(node) === "class_methods";

/** `def User.load` and the methods in `class << User` belong to `User`, wherever they are. */
function declareMethod(node, declare) {
    const around = declare.scope.parent.enclosingClass,
        holder = holderOf(node),
        owner = holder && (field(holder, "object") ?? field(holder, "value"));
    if (around && around.suffix === undefined) declare.home((t) => t.literal());
    else if (/^(?:constant|scope_resolution)$/.test(owner?.type) && owner.text !== around?.fullName) {
        declare.home((t) => t.of(owner));
        declare.receiver((t) => t.of(owner));
    }
}

/** The other name stands for the method itself. */
function declareAlias(alias, name, node, declare) {
    declare.field(alias, (t) => t.get(ruby.isStatic(node) ? t.self(node.scope) : t.instance(t.self(node.scope)), name));
}

/** The values that a method can return: those after `return`, and the last one. */
function returnedValues(node) {
    if (/^initialize$|=$/.test(field(node, "name")?.text)) return [];
    const body = field(node, "body"),
        values = [body],
        pending = [body];
    for (const child of pending) {
        if (!child || isMethod(child) || child.type === "class" || child.type === "lambda") continue;
        if (child.type === "return")
            values.push(
                child.namedChildren[0]?.namedChildren.length === 1
                    ? child.namedChildren[0].namedChildren[0]
                    : child.namedChildren[0],
            );
        else pending.push(...child.namedChildren);
    }
    return values.filter((value) => value && value.type !== "nil");
}

function call(node, t) {
    const receiver = field(node, "receiver"),
        name = methodName(node),
        of = t.of(receiver),
        block = field(node, "block"),
        [argument] = argumentsOf(node);
    if (block?.opens.kind === "class") return t.function([], membersOf(block.opens, t));
    if (name === "class") return receiver?.type === "self" ? classOf(node.scope, t) : null;
    if ((name === "call" || name === undefined) && t.list[of]?.[0] === "function") return t.call(of);
    // `Hash.new { |users, id| users[id] = User.new }`
    if (name === "new" && /^(?:Array|Hash|Set)$/.test(receiver?.text)) return collection(t, receiver.text, t.of(block));
    if (name === "super") return superValue(node, t);
    const result = t.call(t.called(node));
    if (KEEPS_OBJECT.test(name)) return t.first([result, receiver ? of : t.self(node.scope)]);
    // `include Singleton`
    if (receiver?.type === "constant" && name === "instance") return t.first([result, t.instance(of)]);
    if (receiver && block && REDUCES.test(name)) return t.first([result, t.guess(started(node, t))]);
    if (MAPS.test(name)) {
        const element = block
            ? t.of(block)
            : isSymbol(argument?.namedChildren[0])
              ? t.call(t.get(t.parameter(t.called(node), 0, 0), symbolName(argument.namedChildren[0])))
              : null;
        return t.first([list(t, element), result]);
    }
    return result;
}

export const ruby = {
    catchAll: ["method_missing"],
    scopes: {
        class: "class",
        module: "class",
        method: "function",
        singleton_method: "function",
        lambda: "function",
        block: blockScope,
        do_block: blockScope,
    },
    names: new Set(["identifier", "constant"]),
    access: { scope_resolution: ["scope", "name"] },
    sends: { call: ["receiver", "method"], identifier: [], super: [], element_reference: [] },
    callees: {
        call(node, t) {
            if (field(node, "method")?.type === "super") return superMethod(node, t);
            if (methodName(node) === "new") return t.of(field(node, "receiver")) ?? t.self(node.scope);
            if (!isAssigned(node)) return null;
            // `user.name = "Ann"` calls `name=`, which can come from `attr_accessor :name`.
            const of = t.of(field(node, "receiver")),
                setter = `${methodName(node)}=`;
            return of === null
                ? t.add(["get", null, setter])
                : t.first([t.get(of, setter), t.get(of, methodName(node))]);
        },
        identifier: (node, t) => (node.text === "new" ? t.self(node.scope) : null),
        super: superMethod,
        element_reference: (node, t) => t.get(t.of(field(node, "object")), isAssigned(node) ? "[]=" : "[]"),
    },
    calls: { call: (node) => (methodName(node) === "new" ? field(node, "receiver") : field(node, "method")) },
    builtins: new Set(KEYWORDS.split(" ")),
    isType: () => false,
    resultOf: () => null,
    returned: returnedValues,
    isStatic: (node) => (isForClasses(holderOf(node)) ? "users" : /^singleton/.test(holderOf(node)?.type)),
    bodyIsStatic: true,
    mixins: "module",
    runsOnNew: /Mailer$/,
    isClosed: (node) => /class|method|module/.test(node.type),
    visibleSpaces: (space) => [space],
    isVisible: (from, to) => isTestPath(from) || !isTestPath(to),
    hasParts: true,
    outsideMembers: {
        ...COMMON_MEMBERS,
        ...each("detect fetch max_by min_by sample", element),
        ...each(
            "compact each each_with_index each_with_object freeze joins order reject reverse_each rotate select shuffle sort_by to_a uniq where with_index",
            same,
        ),
        ...each("each_value", elements),
        ...each("group_by", (value) => listOf(null, pairs(value))),
        ...each("each_cons each_slice partition", parts),
        ...each("append insert prepend push unshift", same),
        ...always(NO_ELEMENTS, nothing),
    },
    openTypes: new Set(CORE.split(" ")),
    implicitSelf: isConstant,

    declare: {
        ...always("class module", declareClass),
        ...always("method singleton_method", declareMethod),
        ...always("lambda_parameters method_parameters", (node, declare) => declareParameters(node, declare)),
        ...always("block do_block", declareClassBody),
        block_parameters: (node, declare) =>
            declareParameters(node, declare, (i, part) => (t) => blockParameter(node.parent.parent, i, t, part)),
        assignment(node, declare) {
            const left = field(node, "left"),
                right = field(node, "right");
            // A hash with keys such as `:name` is a record, whose values have little in common.
            if (left.type === "element_reference" && !/^(?:simple_symbol|string)$/.test(left.namedChildren[1]?.type))
                valuesAdded(field(left, "object"), declare).push(right);
            assign(left, filled(right, left, declare), node, declare);
        },
        operator_assignment(node, declare) {
            ruby.declare.assignment(node, declare);
            declareOperator(node, declare, field(node, "left"), field(node, "operator").text.slice(0, -1));
        },
        binary(node, declare) {
            const left = field(node, "left"),
                operator = field(node, "operator").text;
            if (operator === "<<") valuesAdded(left, declare).push(field(node, "right"));
            declareOperator(node, declare, left, operator);
        },
        unary: (node, declare) =>
            declareOperator(node, declare, field(node, "operand"), `${field(node, "operator").text}@`),
        for: (node, declare) =>
            assign(
                field(node, "pattern"),
                (t) => t.item(inner(field(node, "value"), t), "pair"),
                field(node, "value"),
                declare,
            ),
        exception_variable(node, declare) {
            const types = named(field(node.parent, "exceptions"));
            declare.variable(node.namedChildren[0], (t) => t.any(types.map((type) => t.type(type))));
        },
        when: (node, declare) =>
            narrow(
                field(node.parent, "value"),
                node.childrenForFieldName("pattern").map((pattern) => pattern.namedChildren[0]),
                field(node, "body"),
                declare,
            ),
        if(node, declare) {
            const condition = field(node, "condition");
            if (condition.type === "call" && /^(?:is_a|kind_of|instance_of)\?$/.test(methodName(condition)))
                narrow(field(condition, "receiver"), argumentsOf(condition), field(node, "consequence"), declare);
        },
        identifier(node, declare) {
            if (node.text !== "new" || declare.collector.declared.has(node)) return;
            declare.label(node);
            declare.use(node, (t) => t.get(t.self(node.scope), "new"), { count: 0 });
        },
        setter: (node, declare) => declare.label(node.namedChildren[0]),
        alias(node, declare) {
            const [name, alias] = [field(node, "name"), field(node, "alias")];
            declare.label(name);
            declare.label(alias);
            declareAlias(alias.text, name.text, node, declare);
        },
        yield: (node, declare) =>
            declareYield(declare.scope, (t) =>
                t.function(
                    named(node.namedChildren[0]).map((value) => t.of(value)),
                    null,
                ),
            ),
        call(node, declare) {
            const receiver = field(node, "receiver"),
                method = field(node, "method"),
                name = method?.text,
                [argument] = argumentsOf(node),
                of = (t) => (receiver ? t.of(receiver) : t.self(node.scope));
            if (!method && receiver)
                declare.use(node, (t) => t.get(of(t), "call"), { count: argumentsOf(node).length });
            if (receiver && ADDS.test(name)) valuesAdded(receiver, declare).push(...argumentsOf(node));
            if (/^attr_(?:accessor|reader)$/.test(name))
                for (const attribute of argumentsOf(node).filter(isSymbol))
                    declare.field(symbolName(attribute), (t) =>
                        t.function([], t.get(t.self(node.scope), `@${symbolName(attribute)}`)),
                    );
            if (name === "alias_method" && argumentsOf(node).every(isSymbol))
                declareAlias(...argumentsOf(node).map(symbolName), node, declare);
            // `new` calls the own `new` of the class too, when it has one.
            if (name === "new") declare.use(method, (t) => t.get(of(t), name), { count: argumentsOf(node).length });
            if (!receiver && (name === "new" || ruby.builtins.has(name))) declare.label(method);
            if (name === "extend" && receiver) declareExtension(node, declare);
            if (isSymbol(argument) && SENDS.test(name))
                declare.use(argument, (t) => t.get(of(t), symbolName(argument)));
            // In the body of a class, a symbol likely names a method that is called later: `before_save :set_slug, if:
            // :fresh?`.
            if (!receiver && !ruby.builtins.has(name) && node.scope.enclosingFunction.kind === "class")
                for (const symbol of symbolsIn(argumentsOf(node)))
                    declare.use(symbol, (t) => t.guess(t.get(t.instance(t.self(node.scope)), symbolName(symbol))));
            const passed = argumentsOf(node).at(-1);
            if (passed?.type !== "block_argument") return;
            const [block] = passed.namedChildren;
            if (isSymbol(block)) declare.use(block, (t) => t.get(blockParameter(node, 0, t), symbolName(block)));
            else declareYield(declare.scope, (t) => t.parameter(t.called(node), 0));
        },
    },

    terms: {
        ...always("then else begin block do_block block_body body_statement parenthesized_statements", last),
        ...always("integer float true false symbol simple_symbol regex range unary method singleton_method", literal()),
        ...always("string chained_string heredoc_beginning subshell character", literal("String")),
        ...always("if unless conditional elsif", either("consequence", "alternative")),
        ...always("if_modifier unless_modifier rescue_modifier", either("body")),
        ...always("string_array symbol_array", (_node, t) => list(t, t.literal("String"))),
        ...always("instance_variable class_variable", (node, t) => t.get(t.self(node.scope), node.text)),
        call,
        identifier(node, t) {
            if (isVariable(node, node.scope, t)) return t.named(node.text, node.scope, node.startIndex);
            return KEEPS_OBJECT.test(node.text)
                ? t.first([t.call(t.called(node)), t.self(node.scope)])
                : t.call(t.called(node));
        },
        super: superValue,
        self: (node, t) => t.self(node.scope),
        scope_resolution: (node, t) =>
            field(node, "scope")
                ? t.get(t.of(field(node, "scope")), field(node, "name").text)
                : t.name(field(node, "name").text),
        lambda: (node, t) => t.signature(node.opens),
        right_assignment_list: (node, t) => t.tuple(node.namedChildren.map((value) => t.of(value))),
        array: (node, t) => list(t, t.any(node.namedChildren.map((element) => t.of(element)))),
        hash: (node, t) =>
            t.with(t.literal("Hash"), [
                t.literal(),
                t.itself(t.any(node.namedChildren.map((pair) => t.of(field(pair, "value"))))),
            ]),
        element_reference: (node, t) => t.first([t.call(t.called(node)), t.item(t.of(field(node, "object")))]),
        assignment: (node, t) => t.of(field(node, "right")),
        operator_assignment: (node, t) => t.any([t.of(field(node, "left")), t.of(field(node, "right"))]),
        binary(node, t) {
            const operator = field(node, "operator").text,
                left = t.of(field(node, "left")),
                right = t.of(field(node, "right"));
            if (/^(?:\|\||or)$/.test(operator)) return t.any([left, right]);
            if (/^(?:&&|and)$/.test(operator)) return right;
            return t.call(t.get(left, operator));
        },
        case: (node, t) =>
            t.any(
                node.namedChildren
                    .filter((child) => child.type === "when" || child.type === "else")
                    .map((branch) => t.of(branch.type === "when" ? field(branch, "body") : branch)),
            ),
    },
};
