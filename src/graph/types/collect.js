/**
 * One walk over a syntax tree that records what each definition is (its type, parameters, parents and fields) and every
 * use of a name. Local variables disappear: a use of `x` becomes the term of the value that `x` holds there.
 *
 * A language is a table:
 *   scopes      node type → "class", "function", "namespace" or "block", or (node) → one of these
 *   names       node types that name something by themselves
 *   typeNames   those of `names` that only name types, where a type and a value can share a name
 *   isTypeName  (node) → the same, where only the place of a name tells. Such a name never means a local variable,
 *               unlike a type in C++: `Finder finder(start)` can look like a function with a parameter of the type
 *               `start`.
 *   access      node type → [field of the object, field of the member name], where a function can find one of them, or
 *               (node) → both
 *   sends       node type → the same for a node that also is the call. Without an object it calls the bare name. An
 *               empty list is for a node that is a call by itself, such as a bare name in Ruby.
 *   callees     node type → (node, terms) → what a node of `sends` calls, where that is not its name
 *   calls       node type → field of the called expression
 *   carriers    node type → field of the expression that is called when the node is, as in `Box[int](1)`. A child
 *               without a field name goes by its position among the named children, or by a function of the node.
 *   declare     node type → (node, declare) for nodes that introduce names, fields or parents
 *   terms       node type → (node, terms) for other expressions and types
 *   isType      (node) → whether everything below is a type annotation, which has no effect at run time
 *   builtins    names of the language itself
 *   skip        node types without uses, such as imports
 *   hidden      (source) → `{ index, name, isCall }` of each name in the text that the tree has no node for, such as
 *               some macros
 *   readsComments    whether comments tell types, as in PHP
 *   definitionOf, nameOf, resultOf   (node) → node, where the defaults do not fit. The result can also be a term.
 *   sourceOf    (node) → the definition that the uses in a node belong to, such as the function below a decorator
 *   declaredType  (function node) → the function type that is declared for it elsewhere, as in `const run: Handler = …`
 *   bodyOf      (class node) → the part that sees the members of the class, where the grammar has no field for it
 *   returned    (function node) → the nodes of the values it returns, for a function without a declared result
 *   hasExports       whether another file sees only what this one exports
 *   namespaceOf      (node) → the name of the namespace that a "namespace" scope is for
 *   namespacesIn     (source) → the namespaces by their place in the text, for a file with syntax errors, which can end
 *                    one too early
 *   visibleSpaces    (namespace, isType) → the namespaces whose names can be used there without an import
 *   isGlobal         node types of definitions that belong to no namespace, such as macros
 *   headers          the paths of files to include. A file then sees the names of the files it includes and of no
 *                    others, and a declaration that it sees stands for the definition elsewhere.
 *   spacesOf         (paths, options) → a map of each path to the namespace of the file, for a language where the
 *                    folder tells it
 *   argumentsOf      (call) → its arguments. With this, a call only means the overloads that take as many.
 *   given            (call, term, terms) → the term of what is called together with the arguments, if these have
 *                    labels. With this, a call only means the overloads whose parameters have these labels in this
 *                    order, "_" for none.
 *   hasParts         whether types with the same full name are one type, as with the classes of Ruby, or (node) →
 *                    whether that definition is a part of all with its full name
 *   openTypes        names of outside types that the repository can add members to as if it defined them
 *   choosesByTypes   whether the types of the arguments decide between overloads that take as many
 *   countsTypes      whether a name with another number of type arguments means another type or function: `Result` and
 *                    `Result<T>`. A call names all of them, or its arguments tell them.
 *   infersExactly    whether a type parameter takes exactly the type of the argument, and so fits better than a parent
 *                    of that type
 *   takesNull        (type) → whether a value of the type can be null without `?`. By default, none can.
 *   hasExactTypes    whether an argument of another type is an error, so that a call never means a function that asks
 *                    for one
 *   converts         whether an argument can become a value of an outside type that a parameter asks for, without a
 *                    sign in the code
 *   isConst          (node) → whether a method leaves its receiver as it is. Calls on a value that can't change mean
 *                    such a method.
 *   hasVirtual       whether subclasses can only replace the methods that `declare.virtual` names
 *   replaces         (node) → what a method can stand for: that of a parent "class", an "interface", or "nothing" but
 *                    itself. With "interface only", a value of the class does not have it.
 *   replacesByName   whether that goes by the name and the number of parameters alone, as for a trait of Rust. The
 *                    methods that a type has without an interface then come before the others.
 *   extension        the kind of definitions that add members to the type in their `alias`
 *   outsideMembers   name → (value) → what a member with this name of an outside value gives, or null. That can have a
 *                    function `byArgument`, for a call whose first argument decides, or `takes`: what the function gets
 *                    that is passed to the member. `result: null` says that nothing is known, and `canBeElement` that
 *                    it can stand for what is in it.
 *   hasNamedConstructors   whether a constructor has the name of its class, and so is no member
 *   hasExactArity    whether functions with another number of arguments are other functions, so that a call never means
 *                    them
 *   implicitSelf     whether a bare name can be a member of the enclosing class, or (name) → whether it goes by the
 *                    place in the code: a member of any class around it, whatever `this` is
 *   hidesByKind      whether a method hides the methods of a parent with its name, but no property
 *   callsOnlyMethods whether a call of a bare name never means a variable
 *   isInner          (class node) → whether its code has an instance of the class around it. With this, the header of a
 *                    class and a class inside it see its companion and nested types.
 *   hasNamedArguments      whether an argument can name its parameter
 *   callMember       the member that runs when an instance is called: `load(id)` for `load.invoke(id)`
 *   readsNoFunctions whether a bare name only means a function in a call, as other uses are written `::save`
 *   outsideTypes     the types of the standard library with the names of their parents. Those of other types are
 *                    unknown.
 *   hasExtensions    whether functions outside a type can add members to it, for the files that import them
 *   facadeOf         (path) → the name of a class that stands for the file in other languages
 *   accessors        (name) → other names of a member that is defined in another language
 *   indexer          the member that `items[0]` calls
 *   iterators        the member that a loop calls, and the member of its result that gives each element
 *   isStatic         (node) → whether a definition belongs to its class itself. With this, a class and its instances
 *                    have different members. In a mixin it can be "users": the classes with the mixin have it
 *                    themselves. Null for a member that both can have, as `Shape.draw = …` in JavaScript.
 *   mixins           the kind of types that give members to the instances of a class, and none to the class itself
 *   runsOnNew        the outside parents whose classes pass a call of an unknown member on to a new instance
 *   bodyIsStatic     whether code in the body of a class, outside its methods, runs on the class itself
 *   isClosed         (node) → whether a function or class does not see the local variables around it
 *   seesClassBody    whether code in the body of a class, outside its methods, sees the members by their bare names
 *   refinesFields    whether what a class puts into a field says more than the type that a parent declares for it
 *   isDynamic        whether code can call a method that only the subclasses of a type have
 *   definesInOrder   whether the name of a function is a variable that gets its value where the function is written
 *   sharesNames      whether a variable belongs to its whole function, also before its first value
 *   runsAlone        (path) → whether no other file sees what this one defines, as for a file of tests
 *   isLoadedWith     (path, other) → whether both files are loaded into one namespace, in the order of their names
 *   seesMember       (path, node) → whether a file sees a member, where it does not see all
 *   catchAll         the members that run for a name that a class, or in Python a module, does not have
 *   packageName      (root) → what a file calls its package. An import without another name has this one, whatever its
 *                    path is.
 *   sharesVariables  whether other files see variables of the file that are no definitions
 */
import { pushMap } from "../../util/paths.js";
import { exitOf, part } from "./nodes.js";
import { NO_CALL, Terms } from "./terms.js";

export const USE = Object.freeze({
    CALL: 1,
    MEMBER: 2,
    TYPE: 4,
    EXTENDS: 8,
    IMPLEMENTS: 16,
    CALL_IF_FN: 32,
    VALUE_ONLY: 64,
    NO_GUESS: 128,
});
/** The flags of a call also hold the number of its arguments plus one, from this bit on. */
export const ARGUMENTS_SHIFT = 8;
const UNKNOWN = () => null;
/** The values that have no members. */
const NOTHING = /^(?:nil|none|null|null_literal|undefined)$/;
/**
 * A field that gets very many different values, as the one for all results in a generated parser, can hold anything.
 */
const MAX_VALUES = 24;
const isSome = (value) => value != null && value !== false && value.length !== 0;
/** One in so many levels of a deep tree is worked out before the levels above it. */
const DEEP = 200;

/** Keeps the first value of a key. A name in the code can be that of an inherited property, such as `constructor`. */
function keep(object, key, value) {
    if (!Object.hasOwn(object, key)) object[key] = value;
}

class Scope {
    constructor(kind, parent, suffix) {
        Object.assign(this, {
            kind,
            parent,
            suffix,
            names: new Map(),
            params: [],
            self: null,
            definitions: [],
            namespace: parent?.namespace ?? "",
        });
    }

    /** The nearest scope that satisfies the test, starting here. */
    closest(test) {
        return test(this) ? this : (this.parent?.closest(test) ?? null);
    }

    get isSpace() {
        return this.kind === "module" || this.kind === "namespace";
    }
    get enclosingClass() {
        return this.closest((s) => s.kind === "class");
    }
    get enclosingFunction() {
        return this.closest((s) => s.kind !== "block");
    }

    /**
     * Whether a name is a member that this class has in this file. Another file can add more to one with `hasParts`.
     */
    has(name) {
        return this.names.has(name) || Boolean(this.fieldNames?.has(name));
    }

    bind(name, binding) {
        pushMap(this.names, name, binding);
    }
}

/**
 * Finds the binding of a name for a use at `position`. A closure can run later, so it sees the last value. With
 * `sharesNames`, a use before the first value still means that variable. A test such as `x is User` can narrow its
 * type.
 */
function lookup(
    name,
    from,
    position,
    { sharesNames, seesClassBody, callsOnlyMethods, isClosed, isTypeName, isModuleTree, separateTypes, macroName },
    { isCall, isNarrowed, isType },
) {
    let isOuter = false,
        isMember = false,
        isOutOfSight = false;
    const holds = ({ start, end }) => (end ? start <= position && position < end : isOuter || start <= position);
    for (let scope = from; scope; scope = scope.parent) {
        let bindings = scope.names.get(name);
        if (!isNarrowed) bindings = bindings?.filter((b) => !b.isNarrowed);
        if (bindings && scope.kind === "class" && (scope !== from.enclosingFunction || !seesClassBody))
            bindings = bindings.filter((b) => b.isTypeParameter || (b.isInitial && !isMember));
        if (isCall) bindings = bindings?.filter((b) => (callsOnlyMethods ? b.isDefinition || b.isAlias : !b.isData));
        if (isType && isTypeName && !scope.isSpace)
            bindings = bindings?.filter(
                (b) => b.isDefinition || b.isAlias || b.isTypeParameter || b.suffix !== undefined,
            );
        // In `def add(dogs: list[dogs.Dog])`, the type is from the module `dogs`.
        if (sharesNames && scope.kind === "function" && position < scope.bodyStart)
            bindings = bindings?.filter((b) => b.isTypeParameter);
        if (isOutOfSight) bindings = bindings?.filter((b) => b.isDefinition || b.isAlias);
        // In Rust, a module and a function can have the same name; in Luau, types and values live in separate namespaces.
        const fitting = isModuleTree
            ? bindings?.filter(({ kind }) => (isType ? /^(?:class|module)$/.test(kind) : kind !== "module"))
            : separateTypes
              ? bindings?.filter((b) =>
                    isType ? b.kind === "class" || b.isTypeParameter : b.kind !== "class" && !b.isTypeParameter,
                )
              : null;
        if (fitting?.length) bindings = fitting;
        else if (separateTypes) bindings = null;
        if (bindings?.length) {
            const known = bindings.findLast(holds);
            if (known) return known;
            const later = bindings.find(({ end }) => !end);
            if (later && (sharesNames || scope.kind === "module")) return later;
        }
        // What is around a module is only there after `use super::*`.
        if (isModuleTree && scope.kind === "module" && !macroName(name)) return null;
        if (scope.kind === "function") isOuter = true;
        if (scope.kind !== "block") isMember = scope.kind === "function" && scope.suffix !== undefined;
        if (scope.node && isClosed?.(scope.node)) isOutOfSight = true;
    }
    return null;
}

const isInside = (position, node) => node?.startIndex <= position && position < node.endIndex;
/**
 * Whether a node is a part of a condition, a loop or a `try` that the code can pass by, or a function, which runs
 * another time.
 */
const isBranch = (node) =>
    node.opens?.kind === "function" ||
    /^(?:case_|catch|default_|else|except|rescue|switch_(?:case|default)|when)/.test(node.type) ||
    (/^(?:alternative|body|consequence)$/.test(node.fieldName) &&
        /^(?:elsif|for|if|try|unless|while)/.test(node.parent.type));
/** What a `break` and a `continue` end. */
const ENDS = { break: /^(?:case_|default|do_|for|switch_|until|while)/, continue: /^(?:do_|for|until|while)/ };

/**
 * The loops around a binding, in its scope, that can come back to `position`. What a `for` goes through is only read
 * once.
 */
function* loopsAround({ node, scope } = {}, position) {
    for (; node && node.opens !== scope; node = node.parent) {
        if (
            ENDS.continue.test(node.type) &&
            isInside(position, node) &&
            !isInside(position, node.childForFieldName("right"))
        )
            yield node;
    }
}

/**
 * Of the bindings before `position`, or in a loop that ends there, those whose values can still be there. The code of a
 * branch does not come to the other branches, nor past its `return`, except from a `try` body. A value in each branch
 * of an `if` hides what was before.
 */
function reaching(bindings, position, loop) {
    const found = [],
        given = new Map();
    for (const binding of bindings.slice(-MAX_VALUES).reverse()) {
        let isSure = true,
            exit;
        for (let { node } = binding; node && node.parent !== loop && node.opens !== binding.scope; node = node.parent) {
            const { parent } = node,
                isAround = isInside(position, node);
            if (isBranch(node)) {
                if (isAround) break;
                const others = parent.childrenForFieldName("alternative");
                const isOther = /^(?:elsif|if|switch|unless)/.test(parent.type) && isInside(position, parent);
                if (node.opens?.kind === "function" || (node.fieldName === "body" && /^try/.test(parent.type)))
                    exit = undefined;
                else exit ??= exitOf(node) ?? (isOther && binding.start <= position ? "other" : undefined);
                if (isSure && !exit) given.set(parent, (given.get(parent) ?? new Set()).add(node));
                isSure &&=
                    others.length > 0 &&
                    !/^el(?:if|se_if)/.test(others.at(-1).type) &&
                    given.get(parent)?.size > others.length;
            }
            if (!isAround && ENDS[exit]?.test(node.type)) exit = undefined;
        }
        if (exit && !(loop && exit === "continue")) continue;
        found.unshift(binding);
        if (isSure) return { found, start: binding.node?.startIndex };
    }
    return { found };
}

/** What a language table sees while it declares names: `declare.variable(node.childForFieldName("name"), …)`. */
class Declare {
    constructor(collector) {
        this.collector = collector;
    }

    /**
     * `value` gets the terms of the file and returns the term of the variable. Up to the end of `after`, the name still
     * means what it did before, as in `let x = x.trim()`. With `isData`, a call of the name looks further outwards for
     * a function.
     * With `isInitial`, only the code that creates an instance sees it, and with `end` only the code before that
     * position.
     * With `isAlias`, it is a definition of another file, as an import gives it, and with `suffix` one of this file.
     */
    variable(name, value = UNKNOWN, { after, suffix = this.collector.definitions.byName.get(name), ...options } = {}) {
        if (!name) return;
        this.collector.declared.add(name);
        const scope = this.scopeOf(name.text);
        if (suffix === undefined && scope !== this.scope)
            suffix = scope.names.get(name.text)?.find((b) => b.suffix !== undefined && !b.isDefinition)?.suffix;
        // `T Make<T>()` uses a type parameter before it is declared.
        const start = options.isTypeParameter ? 0 : after ? after.endIndex : name.startIndex;
        scope.bind(name.text, { node: name, start, value, scope, suffix, ...options });
    }

    /**
     * The name for a definition of another file, as an import gives it. What follows the node `after` sees it, up to
     * `end`.
     */
    imported(name, value, { after = null, end } = {}, scope = this.scopeOf(name)) {
        scope.bind(name, { start: after?.endIndex ?? 0, end, value, isAlias: true, scope });
    }

    /** Where a new value for a name belongs. */
    scopeOf(name) {
        return this.scope.enclosingFunction.outerNames?.has(name) ? this.collector.scopes[0] : this.scope;
    }

    /** The rest of the scope is in this namespace. */
    namespace(name) {
        this.scope.namespace = name;
    }

    /**
     * The name of a class from the class around it, when its id does not say where it is, as for `class Conf` in
     * `module Shop`.
     */
    fullName(name) {
        const outer = this.scope.parent.enclosingClass?.fullName;
        this.scope.fullName = outer ? `${outer}.${name}` : name;
    }

    /** The function writes to the variable of the module, as after `global` in Python. */
    outer(name) {
        (this.scope.enclosingFunction.outerNames ??= new Set()).add(name.text);
    }

    /** A name that is not a use, such as the one of a keyword argument. */
    label(name) {
        this.collector.declared.add(name);
    }

    /** A parameter counts for the type of its function, even without a name. */
    parameter(
        name,
        value = UNKNOWN,
        { isTyped = true, isOptional = false, isRest = false, isInitial = false, label } = {},
    ) {
        const { scope } = this,
            idx = scope.params.length;
        const canInferArg =
            !isTyped &&
            !isRest &&
            scope.kind === "function" &&
            scope.suffix !== undefined &&
            !this.collector.language.choosesByTypes;
        const boundValue = canInferArg
            ? value === UNKNOWN
                ? (t) => t.arg(scope.suffix, idx)
                : (t) => value(t) ?? t.arg(scope.suffix, idx)
            : value;
        this.variable(name, boundValue, { isTyped, isInitial });
        scope.params.push(value);
        if (this.collector.language.hasNamedArguments) (scope.paramNames ??= []).push(name?.text ?? null);
        if (label) (scope.labels ??= []).push(label);
        if (!isOptional && !isRest) scope.required = (scope.required ?? 0) + 1;
        if (isRest) Object.assign(scope, { hasRest: true, rest: scope.params.length - 1 });
    }

    /**
     * A new value for a variable. Its declared type stays, and a closure changes the variable of the outer function.
     */
    assign(name, value, { after = null, isData = false } = {}) {
        const known = this.collector.lookup(name.text, this.scope, name.startIndex, { isNarrowed: false }),
            end = name.parent.endIndex;
        // What a test said is over.
        for (let test; (test = this.collector.lookup(name.text, this.scope, end))?.isNarrowed; ) test.end = end;
        if (!known) {
            this.variable(name, value, { after, isData });
            return;
        }
        if (known.isTyped || known.isDefinition) return;
        known.scope.bind(name.text, {
            ...known,
            node: name,
            start: after ? after.endIndex : name.startIndex,
            value,
            isData,
            members: null,
        });
    }

    /**
     * In this scope, between `startIndex` and `endIndex`, a test such as `x instanceof User` gives a variable a more
     * specific type.
     */
    narrow(name, value, { startIndex: start = 0, endIndex: end = Infinity } = {}) {
        this.scope.bind(name, { start, end, value, isNarrowed: true, scope: this.scope });
    }

    typeParameter(name, bound = UNKNOWN) {
        if (!name) return;
        this.variable(name, (t) => t.param(name.text, bound(t)), { isTypeParameter: true });
        this.typeParameters([name.text]);
    }

    /** The order of type parameters that are declared elsewhere. */
    typeParameters(names) {
        (this.scope.typeParams ??= []).push(...names);
    }

    /**
     * A field of the enclosing class, or of what a function makes. It can hold any value that it gets, unless its type
     * is declared.
     */
    field(name, value, { isTyped = false } = {}) {
        const owner = this.scope.enclosingClass ?? this.scope.closest((s) => s.maker)?.maker;
        if (!owner) return;
        (owner.fieldNames ??= new Set()).add(name);
        this.collector.fields.push({ owner, name, value, isTyped });
    }

    known(name) {
        return name && this.collector.lookup(name.text, this.scope, name.startIndex);
    }

    /**
     * What a variable or function without a declared type holds gets one more member, as with `app.start = () => …`.
     */
    member(of, name, value) {
        const known = this.known(of);
        if (!known || known.isTyped) return;
        if (known.suffix !== undefined) this.collector.fields.push({ owner: known, name, value });
        if (known.isDefinition || known.members) known.members?.push([name, value]);
        else {
            const { value: before } = known,
                members = (known.members = [[name, value]]);
            known.value = (t) => {
                known.term = before(t); // A new member can use the value as it was.
                return (known.term = t.extended(known.term, members, this.collector.language.memberOverrides));
            };
        }
    }

    /** A method that subclasses can replace. */
    virtual(name) {
        (this.scope.enclosingClass.virtual ??= new Set()).add(name);
    }

    /**
     * A type that the enclosing class extends or implements, named at `node`. Without a relation it is not named there.
     * The `role` can be "wrappers" for a type whose members come before those of the class itself, "metatypes" for one
     * that the class itself is an instance of, "userMetatypes" for one that the classes with this mixin are instances
     * of, or null for one that gives the class no members.
     */
    parent(node, value, relation = USE.EXTENDS, role = "parents") {
        const owner = this.scope.enclosingClass;
        if (owner) (owner.parents ??= []).push({ line: node.startPosition.row + 1, value, relation, role });
    }

    /** A type gets a parent outside its own definition, as with `impl Display for Point`. */
    implement(node, type, parent, relation = USE.IMPLEMENTS) {
        this.collector.implementations.push({ line: node.startPosition.row + 1, type, parent, relation });
    }

    /** The name of a type that gets members here. That is no use of the type in the file that defines it. */
    reopen(name) {
        this.collector.reopened.add(name);
    }

    /** A macro, or a module with macros, that is not only for its own file. */
    share(value) {
        this.collector.shared.push(value);
    }

    /**
     * All names of `value` can be used in this file, as with `use shapes::*`. With `isGlobal`, in the whole project.
     */
    star(value, { isGlobal = false } = {}) {
        const module = this.scope.closest(({ kind }) => kind === "module");
        (isGlobal ? this.collector.globalStars : module.parent ? (module.stars ??= []) : this.collector.stars).push(
            value,
        );
    }

    /** The same in the current scope only, for the names that `accepts` allows. */
    include(value, accepts = () => true) {
        (this.scope.included ??= []).push({ value, accepts });
    }

    suffixOf(node) {
        return this.collector.definitions.byDeclaration.get(node);
    }

    /**
     * The class of a method that is written outside its class. With `isParameter`, the first parameter is the value it
     * is called on. What follows the node `from` sees the members of the class.
     */
    home(value, { isParameter = false, from = null } = {}) {
        Object.assign(this.scope, { home: value, takesReceiver: isParameter, membersFrom: from?.endIndex });
    }

    /** The class of a non-function member written outside its class, such as an associated const in Rust. */
    homeOf(node, value) {
        const suffix = this.suffixOf(node);
        if (suffix !== undefined) this.collector.placed.push([suffix, { home: value }]);
    }

    /**
     * The file can use all names of another one, and of the files that one includes. The path is written as "store.h"
     * or <store.h>.
     */
    includeFile(specifier) {
        this.collector.includes.add(specifier);
    }

    /** A full name of a definition, where its id does not say it. `t.global` finds the definition by this name. */
    global(name, suffix) {
        if (suffix !== undefined) keep(this.collector.names, name, suffix);
    }

    /** A definition that a call of the function `generic` reaches for a value of the class `of`. */
    method(generic, suffix, of) {
        if (suffix !== undefined) this.collector.implementing.push({ generic, suffix, of });
    }

    /** The enclosing function calls one of its methods, which can be anywhere: `UseMethod("print")` in R. */
    generic(name) {
        const scope = this.scope.closest((s) => s.kind === "function" && s.suffix !== undefined);
        if (scope) scope.generic = name;
    }

    /**
     * What `this` is in a function. It can be nothing, as in a lambda for a function that nobody knows yet. With
     * `maker`, a function with a `suffix`, it is what `new` makes of that one.
     */
    receiver(value, { isCertain = true, maker } = {}) {
        Object.assign(this.scope, { self: value, isSelfCertain: isCertain, maker });
    }

    /** The function adds a member to a type, as with `fun User.badge()`. */
    extend(type, { isPrivate = false } = {}) {
        this.receiver((t) => t.instance(type(t)));
        Object.assign(this.scope, { extends: type, isPrivate });
    }

    /** The class is an object whose members are also members of the class around it. */
    companion() {
        const owner = this.scope.parent.enclosingClass;
        if (owner) owner.companion = this.scope;
    }

    /**
     * The use of a name that `terms` can't work out from its place in the tree, such as a key in a literal. With
     * `count`, a call.
     */
    use(name, value, { isType = this.isType, isCall = false, count, useFlags = 0 } = {}) {
        if (name)
            this.collector.pending.push({
                node: name,
                name,
                value,
                source: this.source,
                isType,
                isCall,
                count,
                useFlags,
            });
    }

    /** The use of a name in the text of a node that the parser does not look into, such as the body of a macro. */
    useInText(node, offset, name, isCall) {
        const { scope } = this,
            startIndex = node.startIndex + offset,
            use = { text: name, startIndex, startPosition: node.tree.positionAt(startIndex) };
        this.collector.pending.push({
            node: use,
            name: use,
            value: (t) => t.named(name, scope, startIndex, false, isCall),
            source: this.source,
            isType: false,
            isCall,
        });
    }

    /**
     * A name that other files can import. With `isMember`, it is also a member of what the file exports as a whole.
     * `type` is the value of a definition that is no variable.
     */
    export(name, value, { isMember = false, type = null } = {}) {
        (this.scope.exports ??= []).push({ name, value, isMember, type });
    }

    /** After `export { save as store }`, other files can't import `save`. */
    unlisted(name) {
        (this.scope.unlisted ??= []).push(name);
    }

    /** A way to call the values of a type, such as `(event: Event): void` in an interface. */
    signature(scope, value) {
        (scope.signatures ??= []).push(value);
    }

    /** The function that makes a value of the enclosing class when it defines none itself. */
    initializer(value) {
        this.scope.initializer = value;
    }

    /** The type that the enclosing definition is another name for. */
    alias(value) {
        this.scope.alias = value;
    }

    /** Module augmentation (`declare module './ctx' { interface Foo {} }`) merges with the target module's interface. */
    augment(specifier, name) {
        const { scope } = this;
        if (scope.suffix !== undefined && specifier && name) scope.augments = [specifier, name];
    }
}

class Collector extends Terms {
    constructor(language, definitions, imports) {
        super();
        Object.assign(this, {
            language,
            definitions,
            imports,
            scopes: [],
            names: {},
            declared: new Set(),
            reopened: new Set(),
            includes: new Set(),
            later: new Map(),
            pending: [],
            fields: [],
            placed: [],
            stars: [],
            globalStars: [],
            shared: [],
            implementations: [],
            implementing: [],
        });
        this.declare = new Declare(this);
    }

    lookup(name, scope, position, { isCall = false, isNarrowed = true, isType = false } = {}) {
        return lookup(name, scope, position, this.language, { isCall, isNarrowed, isType });
    }

    open(kind, parent, suffix) {
        const scope = new Scope(kind, parent, suffix);
        this.scopes.push(scope);
        return scope;
    }

    openFor(node, kind, outer) {
        const { language, definitions } = this;
        if (kind === "block") return this.open(kind, outer);
        if (kind === "namespace") {
            const inner = this.open(kind, outer),
                name = language.namespaceOf(node);
            inner.namespace = [outer.namespace, name].filter(Boolean).join(".");
            return inner;
        }
        const definition = language.definitionOf?.(node) ?? node;
        const suffix = definitions.byDeclaration.get(definition);
        const name = language.nameOf ? language.nameOf(node) : node.childForFieldName("name");
        const scope = this.open(kind, outer, suffix);
        scope.node = node;
        scope.bodyStart =
            (language.bodyOf ? language.bodyOf(node) : (node.childForFieldName("body") ?? node))?.startIndex ??
            node.endIndex;
        scope.isPart = Boolean(
            typeof language.hasParts === "function" ? language.hasParts(node) : language.hasParts && kind === "class",
        );
        if (name) {
            this.declared.add(name);
            if (language.names.has(name.type) && !(language.headers && outer.isSpace))
                outer.bind(name.text, {
                    start: language.definesInOrder ? node.endIndex : 0,
                    isDefinition: true,
                    kind,
                    block: language.sourceOf?.(node.parent) === node ? node.parent.parent : node.parent,
                    suffix,
                    scope: outer,
                    value: (t) => (kind === "function" ? t.signature(scope) : null),
                });
            else if (outer.kind === "class") (outer.fieldNames ??= new Set()).add(name.text);
        }
        return scope;
    }

    /**
     * What a rule of the language says. In a file with syntax errors, a part that it reads can be missing. Then it says
     * nothing.
     */
    ask(rule, about, more) {
        try {
            return rule?.(about, more) ?? null;
        } catch (error) {
            if (!this.hasErrors || !(error instanceof TypeError)) throw error;
            return null;
        }
    }

    askAll(rules) {
        return rules?.map((rule) => this.ask(rule, this));
    }

    /**
     * Visits all nodes in the order of the text. A sum of a thousand strings is a deeper tree than the stack of
     * JavaScript allows.
     */
    walk(root, module) {
        const next = [{ node: root, scope: module, source: "", isType: false, depth: 1 }],
            deep = [];
        while (next.length) {
            const one = next.pop();
            if (one.depth % DEEP === 0) deep.push(one.node);
            this.visit(one, next);
        }
        for (const node of deep.reverse()) this.of(node); // From the inside, so that `of` never has to go far.
    }

    /** Notes what a node says, and adds what is in it to the nodes that come next. */
    visit({ node, scope, source, isType, depth }, next) {
        const { language } = this,
            { type } = node;
        node.scope = scope = this.spaceOf(node, scope);
        const suffix = this.definitions.byDeclaration.get(language.sourceOf?.(node) ?? node);
        if (suffix !== undefined) {
            source = suffix;
            this.place(suffix, node, scope);
            if (language.isModuleTree && scope.kind !== "class" && scope.parent)
                this.placed.push([suffix, { isInner: 1 }]);
        }
        const space = language.isGlobal?.has(type) ? this.scopes[0] : scope;
        if (language.headers && suffix !== undefined && space.isSpace) space.definitions.push(suffix);
        isType ||= language.isType(node);
        const kind = typeof language.scopes[type] === "function" ? language.scopes[type](node) : language.scopes[type];
        if (kind) {
            scope = this.openFor(node, kind, scope);
            node.opens = scope;
        }
        Object.assign(this.declare, { scope, source, isType });
        while (this.hidden[0]?.index < node.startIndex) {
            const { index, name, isCall } = this.hidden.shift();
            this.declare.useInText(node, index - node.startIndex, name, isCall);
        }
        this.ask(language.declare[type], node, this.declare);
        if (language.skip?.has(type)) return;
        const access = this.accessOf(node),
            name = access ? access.name : language.names.has(type) && !language.builtins.has(node.text) ? node : null;
        if (name && !this.declared.has(name)) this.pending.push({ node, name, source, isType });
        const children = language.readsComments
            ? node.children.filter((child) => child.isNamed || child.type === "comment")
            : node.namedChildren;
        for (const child of children.toReversed())
            if (!access || child !== name) next.push({ node: child, scope, source, isType, depth: depth + 1 });
    }

    /** The scope of the namespace that a node is in by the braces. */
    spaceOf({ startIndex }, scope) {
        if (!this.ranges || !scope.isSpace) return scope;
        const { name } = this.ranges.find(({ start, end = Infinity }) => start < startIndex && startIndex < end) ?? {
            name: "",
        };
        if (name === scope.namespace) return scope;
        return (
            this.scopes.find((one) => one.isSpace && one.namespace === name) ??
            Object.assign(this.open("namespace", this.scopes[0]), { namespace: name })
        );
    }

    /** Notes on which side of its class a member is, and its class if its id names another one of the same name. */
    place(suffix, node, { kind, suffix: owner }) {
        const side = this.language.isStatic?.(node),
            isInClass = kind === "class",
            replaces = isInClass && this.language.replaces?.(node);
        const home = isInClass && owner !== undefined && !suffix.startsWith(`${owner}.`) && this.add(["self", owner]);
        this.placed.push([suffix, { isStatic: side === true ? 1 : side, isAnySide: side === null, replaces, home }]);
    }

    /** The term of an expression or a type. */
    of(node) {
        if (!node) return null;
        if (node.term === undefined) {
            node.term = null; // A value that depends on itself is unknown.
            node.term = this.read(node);
        }
        return node.term;
    }

    /** The object and the name when a node reads a member. */
    accessOf(node) {
        const keys = this.language.access[node.type] ?? this.language.sends?.[node.type];
        if (!keys) return null;
        const [of, name = node] = typeof keys === "function" ? keys(node) : keys.map((key) => part(node, key));
        return of === name ? null : { of, name }; // `User::new` has no member.
    }

    read(node) {
        const { language } = this;
        if (language.terms[node.type]) return this.ask(language.terms[node.type], node, this);
        if (language.names.has(node.type)) return this.meant(node);
        if (language.sends?.[node.type]) return this.call(this.called(node), language.argumentsOf?.(node).length);
        const access = this.accessOf(node);
        return access && this.get(this.of(access.of), access.name?.text, this.isTypeName(access.name));
    }

    /** What a bare name names, or the more specific value that it has at that place. */
    meant(node, isNarrowed = true) {
        return this.named(node.text, node.scope, node.startIndex, this.isTypeName(node), this.callOf(node), isNarrowed);
    }

    isTypeName(node) {
        return this.language.isTypeName?.(node) ?? this.language.typeNames?.has(node.type);
    }

    /** What a node of `sends` calls. */
    called(node) {
        const { of, name } = this.accessOf(node);
        return (node.called ??=
            this.language.callees?.[node.type]?.(node, this) ??
            (of
                ? this.get(this.of(of), name?.text)
                : name && this.named(name.text, node.scope, node.startIndex, false, node)));
    }

    /** A value of the type that a type annotation names. */
    type(node) {
        return this.instance(this.of(node));
    }

    /**
     * What a name means at a place. `call` is the node that calls it, or true for a call whose arguments nobody can
     * count.
     */
    named(name, scope, position, isType, call, isNarrowed) {
        const binding = this.lookup(name, scope, position, { isCall: Boolean(call), isNarrowed, isType }),
            value = this.meaning(name, binding, scope, isType, Boolean(call), position);
        if (!this.language.implicitSelf) return value;
        const count = call?.type
            ? this.language.argumentsOf?.(call).length
            : !call && this.language.readsNoFunctions
              ? NO_CALL
              : undefined;
        return this.first(
            [
                ...this.implicit(name, scope, binding, position, isType),
                value,
                this.outer(name, binding, position, call),
            ],
            { count, isType },
        );
    }

    /**
     * What the call of a local variable means if its value can't be called, where functions have names of their own.
     */
    outer(name, binding, position, call) {
        if (!call || !this.language.callMember || !this.isLocal(binding)) return null;
        const { scope } = binding,
            own = this.implicit(name, scope, { scope: scope.parent }, position),
            outside = this.named(name, scope.parent, position, false, call);
        return this.first([...own, outside], { count: this.language.argumentsOf(call).length });
    }

    isLocal(binding) {
        return Boolean(binding) && binding.suffix === undefined && binding.scope.kind !== "module" && !binding.isAlias;
    }

    /** Whether a name is only that of a variable. Who names `Pet` after `Pet = Union[Dog, Cat]` names neither class. */
    isPlain(name, binding) {
        return Boolean(
            binding?.scope.names.get(name).every((b) => b.suffix === undefined && !b.isAlias && !b.isDefinition),
        );
    }

    /**
     * The functions that a name can mean at a place, where a variable belongs to its whole function. Each branch of an
     * `if` can define one, and code in such a branch means its own. In one block, the last one counts.
     */
    versions(name, { names, node }, position) {
        const all =
            names.get(name)?.filter((b) => b.isDefinition && b.kind !== "class" && b.suffix !== undefined) ?? [];
        const versions = [...new Map(all.map((b) => [b.block, b.suffix]))];
        const around = versions.filter(
            ([block]) =>
                block !== node && block.parent !== node && block.startIndex <= position && position < block.endIndex,
        );
        return (around.length ? around.slice(-1) : versions).map(([, suffix]) => suffix);
    }

    meaning(name, binding, scope, isType, isCall, position) {
        // `fun User(name: String) = User(name.length)` can make an imported `User`.
        if (isCall && binding?.isDefinition) binding = binding.scope.names.get(name).find((b) => b.isAlias) ?? binding;
        if (binding) {
            const isFunction = this.language.sharesNames && binding.isDefinition && binding.kind !== "class";
            const known = isFunction
                ? this.any(this.versions(name, binding.scope, position).map((suffix) => this.def(suffix, isType)))
                : this.valueOf(name, binding, position, isType);
            if (binding.scope.kind !== "module") return known;
            // `try: import x` and then `x = None`.
            return known === null && this.imports.has(name) ? this.name(name, isType) : known;
        }
        if (this.language.builtins.has(name)) return this.literal(name);
        const free = this.name(name, isType, scope.namespace === this.namespace ? undefined : scope.namespace),
            included = this.included(name, scope);
        return included.length ? this.first([...included, free]) : free;
    }

    /** What a name can be from the values that the scopes around it include. */
    included(name, scope) {
        const found = [];
        for (; scope; scope = scope.parent)
            for (const { value, accepts } of scope.included ?? [])
                if (accepts(name)) found.push(this.get(this.ask(value, this), name));
        return found;
    }

    /**
     * The members that a bare name can be, from the class around it outwards. They come before what is outside the
     * class.
     * The header of a class, with its parents, does not see its members.
     */
    implicit(name, scope, binding, position, isType) {
        const members = [],
            { hasExtensions, extension, isInner, implicitSelf } = this.language;
        const isLexical = typeof implicitSelf === "function" && implicitSelf(name);
        // A type belongs to the class itself.
        const self = (...at) => (isType ? this.classOf(this.self(...at)) : this.self(...at));
        let hasInstance = true,
            from = scope;
        for (let owner = scope; owner && owner !== binding?.scope; owner = owner.parent) {
            if (owner.kind !== "class") {
                if (owner.self && !isType && !isLexical) members.push(this.get(this.ask(owner.self, this), name));
                else if (position >= owner.membersFrom) members.push(this.get(self(owner), name));
                continue;
            }
            if (!hasInstance || position < owner.bodyStart) members.push(...(isInner ? this.statics(owner, name) : []));
            else if (owner.isPart || extension || (hasExtensions && !isType) || owner.parents || owner.has(name))
                members.push(this.get(self(owner, from), name));
            hasInstance &&= !isInner || isInner(owner.node);
            if (implicitSelf !== true && !isLexical) break;
            from = owner.parent;
        }
        return members;
    }

    /** The members of a class that need no instance. */
    statics(owner, name) {
        const { companion } = owner,
            isStatic = owner.names.get(name)?.some((b) => b.kind === "class") || owner.fieldNames?.has(name);
        return [isStatic ? owner : null, companion?.parents || companion?.has(name) ? companion : null].map(
            (of) => of && this.get(this.self(of), name),
        );
    }

    get namespace() {
        return this.scopes[0].namespace;
    }

    /**
     * What a variable holds at a place, where each branch of an `if` can give it another value. One from further down
     * in a loop can depend on this one, so the term gets it at the end.
     */
    valueOf(name, binding, position, isType) {
        if (!binding.node || binding.isTyped || binding.isNarrowed || binding.suffix !== undefined)
            return this.bound(binding, isType);
        const all = binding.scope.names.get(name).filter((one) => !one.isNarrowed),
            next = all.indexOf(binding) + 1,
            later = new Set();
        const { found, start = -1 } = reaching(all.slice(0, next), position),
            known = found.map((one) => this.bound(one, isType));
        for (const loop of new Set([binding, all[next]].flatMap((one) => [...loopsAround(one, position)]))) {
            const inside = start < loop.startIndex ? all.filter(({ node }) => isInside(node?.startIndex, loop)) : [];
            for (const one of reaching(inside, loop.endIndex, loop).found) if (!found.includes(one)) later.add(one);
        }
        if (!later.size) return this.any(known);
        const term = this.add(["any", known, [...later].map((one) => one.start)]);
        this.later.set(term, () => ["any", [...known, ...[...later].map((one) => this.bound(one))].filter(isSome)]);
        return term;
    }

    bound(binding, isType) {
        if (binding.suffix !== undefined) return this.def(binding.suffix, isType);
        if (binding.term === undefined) {
            binding.term = null;
            binding.term = this.ask(binding.value, this);
        }
        return binding.term;
    }

    /** The value of `this` at a place, or the instance of the class at `scope` as code in `from` sees it. */
    self(scope, from = scope) {
        const { isConst } = this.language,
            method = isConst && from?.closest((s) => s.kind === "class" || (s.node && isConst(s.node)));
        return this.shaped(this.receiverAt(scope, from), 0, method && method.kind !== "class");
    }

    receiverAt(scope, from) {
        const owner = scope?.closest((s) => s.kind === "class" || s.self || s.membersFrom !== undefined);
        if (!owner) return null;
        if (owner.membersFrom !== undefined) return this.instance(this.ask(owner.home, this));
        if (owner.kind === "class" && owner.suffix !== undefined)
            return this.add(this.onSide(from, ["self", owner.suffix]));
        // An anonymous class has at least the members of its parent.
        const known = this.ask(owner.self, this) ?? this.instance(this.ask(owner.parents?.[0].value, this));
        return owner.isSelfCertain === false ? this.otherwise(known, this.self(owner.parent)) : known;
    }

    /** Marks a term as the class itself, not an instance, in a static member. */
    onSide(scope, term) {
        let member = null;
        for (let inner = scope; inner.kind !== "class"; inner = inner.parent)
            if (inner.kind === "function") member = inner.node;
        const { isStatic, bodyIsStatic } = this.language;
        const side = member ? isStatic?.(member) : bodyIsStatic;
        return side ? [...term, side === "users" ? side : 1] : term;
    }

    /** The enclosing class. With `isSelf`, the class that the method runs for: `cls` in Python, `static` in PHP. */
    class(scope, isSelf) {
        const suffix = scope.enclosingClass?.suffix;
        return suffix === undefined ? null : isSelf ? this.add(["self", suffix, 1]) : this.def(suffix);
    }

    super(scope) {
        const suffix = scope?.enclosingClass?.suffix;
        return suffix === undefined ? null : this.add(this.onSide(scope, ["super", suffix]));
    }

    /** The definition at a node, or the signature of a function that has none. */
    definition(node) {
        const suffix = this.definitions.byDeclaration.get(this.language.definitionOf?.(node) ?? node);
        return suffix === undefined
            ? node.opens?.kind === "function"
                ? this.signature(node.opens)
                : null
            : this.def(suffix);
    }

    /**
     * `least` is the number of arguments it needs, as for a lambda that can leave out `it`. A result that depends on
     * the function comes later.
     */
    signature(scope) {
        const params = this.params(scope),
            least = scope.required ?? 0,
            meta = {
                ...(this.language.choosesByTypes && least < params.length ? { least } : {}),
                ...(scope.hasRest ? { rest: scope.rest } : {}),
            },
            more = Object.keys(meta).length ? [meta] : [];
        const term = this.add(["function", params, `${scope.node.startIndex}`, ...more]);
        this.later.set(term, () => ["function", params, this.result(scope), ...more]);
        return term;
    }

    params(scope) {
        return this.askAll(scope.params);
    }

    /**
     * The declared result of a function, or any of the values that its returns give. That is a guess if one of them is
     * unknown.
     */
    result(scope) {
        const { language } = this,
            { node } = scope;
        const declared = this.ask(language.resultOf, node, this);
        if (declared != null) return typeof declared === "number" ? this.instance(declared) : this.type(declared);
        const terms = (language.returned?.(node) ?? [])
                .filter((value) => value && !NOTHING.test(value.type))
                .map((value) => this.of(value)),
            known = this.any(terms);
        return terms.includes(null) ? this.guess(known) : known;
    }

    /**
     * Parents that are given outside the type. For a type of this file they join its own. Otherwise this returns them
     * as terms, with the line and the relation.
     */
    implemented() {
        const scopes = new Map(this.scopes.filter((s) => s.suffix !== undefined).map((s) => [s.suffix, s])),
            elsewhere = [];
        for (const { line, type, parent, relation } of this.implementations) {
            let of = this.ask(type, this);
            while (this.list[of]?.[0] === "with") of = this.list[of][1];
            const scope = this.list[of]?.[0] === "def" ? scopes.get(this.list[of][1]) : null;
            if (scope) (scope.parents ??= []).push({ line, value: parent, relation, role: "parents" });
            else if (of != null && this.ask(parent, this) != null)
                elsewhere.push([of, this.ask(parent, this), line, relation]);
        }
        return elsewhere;
    }

    facts() {
        const facts = new Map(),
            of = (suffix) => facts.get(suffix) ?? facts.set(suffix, {}).get(suffix);
        const set = (suffix, values) => {
            for (const key in values) if (isSome(values[key])) of(suffix)[key] ??= values[key];
        };
        const known = this.scopes.filter((scope) => scope.suffix !== undefined),
            functions = new Set(known.filter((s) => s.kind === "function").map((s) => s.suffix));
        for (const scope of known) {
            const { paramNames: names, typeParams, isPart, home, augments } = scope;
            set(scope.suffix, {
                params: this.params(scope),
                names,
                typeParams,
                isPart,
                home: this.ask(home, this),
                augments,
            });
        }
        const overloads = Map.groupBy(
            known.filter(({ node }) => /^(?:function|method)_signature$/.test(node?.type)),
            ({ suffix }) => suffix,
        );
        for (const scope of known.filter((s) => s.kind === "function")) {
            const {
                suffix,
                node,
                params,
                required = 0,
                hasRest,
                rest,
                labels,
                takesReceiver,
                generic,
                isPrivate,
            } = scope;
            const sigs = overloads.get(suffix);
            set(suffix, {
                type: sigs ? this.guess(this.any(sigs.map((one) => this.result(one))), 1) : this.result(scope),
                overloadSignatures: sigs?.length > 1 ? sigs.map((one) => this.signature(one)) : undefined,
                arity: hasRest ? [required, null, rest] : required < params.length && [required, params.length],
                labels: labels?.some((label) => label !== "_") && labels,
                isConst: this.language.isConst?.(node),
                signature: this.of(this.language.declaredType?.(node)),
                extends: this.ask(scope.extends, this),
                takesReceiver,
                generic,
                isPrivate,
            });
        }
        for (const scope of known.filter((s) => s.kind !== "function")) {
            for (const { value, role } of scope.parents ?? []) {
                const term = role && this.ask(value, this);
                if (term != null) (of(scope.suffix)[role] ??= []).push(term);
            }
            const { alias, initializer, companion, virtual, stars, signatures } = scope;
            set(scope.suffix, {
                alias: this.ask(alias, this),
                initializer: this.ask(initializer, this),
                companion: companion && this.def(companion.suffix),
                virtual: virtual && [...virtual],
                stars: this.askAll(stars),
                signatures: this.askAll(signatures),
            });
            for (const { name, value, type } of scope.exports ?? []) {
                const term = this.ask(value, this);
                if (type?.suffix !== undefined && !functions.has(type.suffix))
                    set(type.suffix, { type: this.ask(type.value, this) });
                if (term != null) keep((of(scope.suffix).exports ??= {}), name, term);
            }
            for (const name of scope.unlisted ?? []) (of(scope.suffix).exports ??= {})[name] ??= null;
            this.nameFacts(scope, set, of, functions);
        }
        for (const scope of this.scopes) if (scope.kind === "namespace") this.nameFacts(scope, set, of, functions);
        const fields = Map.groupBy(
            this.fields.filter(
                ({ owner }) => owner.suffix !== undefined && (!owner.members || functions.has(owner.suffix)),
            ),
            ({ owner, name }) => `${owner.suffix}.${name}`,
        );
        for (const [own, all] of fields) {
            const [{ owner, name }] = all,
                values = all
                    .map(({ value, isTyped }) => ({ isTyped, term: this.ask(value, this) }))
                    .filter(({ term }) => term != null);
            const declared = values.find(({ isTyped }) => isTyped),
                terms = new Set(values.map(({ term }) => term)),
                term = declared ? declared.term : terms.size <= MAX_VALUES ? this.any([...terms]) : null;
            // The value is that function, and its type what it returns.
            if (owner.kind !== "class" && functions.has(own)) continue;
            if (this.definitions.suffixes.has(own)) set(own, { type: term });
            else keep((of(owner.suffix).fields ??= {}), name, term);
        }
        for (const name of this.language.sharesNames ? this.scopes[0].names.keys() : []) {
            const versions = this.versions(name, this.scopes[0]);
            if (versions.length > 1 || (versions.length && versions[0] !== name)) set(name, { versions });
        }
        for (const [suffix, values] of this.placed)
            set(suffix, typeof values.home === "function" ? { ...values, home: this.ask(values.home, this) } : values);
        return Object.fromEntries(facts);
    }

    /**
     * Variables of a module or a class: a fact of their own definition, or a field of the module or class. Those of a
     * namespace are fields of the file, by their full name.
     */
    nameFacts(scope, set, of, functions) {
        const suffix = scope.suffix ?? "",
            space = scope.kind === "namespace" && scope.namespace ? `${scope.namespace}.` : "";
        // Members can share a name, as a static one and one of the instances in Swift.
        for (const [name, all] of [...scope.names].flatMap(([name, all]) =>
            [...Map.groupBy(all, (b) => b.suffix).values()].map((some) => [name, some]),
        )) {
            const bindings = all.filter((b) => !b.isNarrowed),
                binding = bindings.findLast((b) => b.isTyped || b.isAlias) ?? bindings.at(-1);
            if (
                !binding ||
                binding.isInitial ||
                (binding.isAlias && this.language.visibleSpaces && !this.language.headers)
            )
                continue; // An import of a file is not visible to others.
            if (this.language.isModuleTree && scope.kind === "module" && scope.parent && binding.suffix !== undefined)
                keep((of(suffix).fields ??= {}), name, this.def(binding.suffix));
            if (binding.isDefinition) continue;
            const found = binding.isTyped || binding.isAlias ? [binding] : reaching(bindings, Infinity).found;
            const term = this.any(
                found.map((one) => (one.suffix === undefined ? this.bound(one) : this.ask(one.value, this))),
            );
            if (binding.suffix === undefined && term != null) keep((of(suffix).fields ??= {}), space + name, term);
            else if (binding.suffix !== undefined && !functions.has(binding.suffix))
                set(binding.suffix, { type: term });
        }
    }

    /** The call of an expression, or null when something else happens with it. */
    callOf(node) {
        const { sends, carriers = {}, calls } = this.language,
            isPart = (table) => {
                const key = table[node.parent?.type];
                return key !== undefined && part(node.parent, key) === node;
            };
        if (sends?.[node.type]) return node;
        while (isPart(carriers)) node = node.parent;
        return isPart(calls) ? node.parent : null;
    }

    /** What a call means by its arguments, where these choose between overloads. */
    calledWith(of, call) {
        const { given, choosesByTypes, argumentsOf } = this.language;
        return given
            ? given(call, of, this)
            : choosesByTypes
              ? this.given(
                    of,
                    argumentsOf(call).map((node) => this.of(node)),
                )
              : of;
    }

    callFlags(call, count = call && this.language.argumentsOf?.(call).length) {
        return count == null ? (call ? USE.CALL : 0) : USE.CALL | ((count + 1) << ARGUMENTS_SHIFT);
    }

    uses() {
        const uses = new Map(),
            add = (source, ...use) => {
                if (!uses.has(source)) uses.set(source, []);
                uses.get(source).push(...use);
            };
        for (const { suffix, parents = [] } of this.scopes) {
            for (const { line, value, relation } of suffix === undefined ? [] : parents) {
                const term = this.ask(value, this);
                if (term != null && relation) add(suffix, line, relation, term);
            }
        }
        for (const { node, name, value, source, isType, isCall, count, useFlags = 0 } of this.pending) {
            const isSend = this.language.sends?.[node.type] && !value,
                isMember = isSend ? Boolean(this.accessOf(node).of) : node !== name;
            if (!isMember && !value) {
                const binding = this.lookup(name.text, node.scope, node.startIndex, {
                    isCall: Boolean(this.callOf(node)),
                    isNarrowed: false,
                    isType: this.isTypeName(node),
                });
                if (this.isLocal(binding)) {
                    const call = this.language.callMember && this.callOf(node),
                        count = call && this.language.argumentsOf(call).length;
                    const term =
                        call &&
                        this.first(
                            [
                                this.instance(this.valueOf(name.text, binding, node.startIndex)),
                                this.outer(name.text, binding, node.startIndex, call),
                            ],
                            { count },
                        );
                    if (term != null)
                        add(
                            source,
                            name.startPosition.row + 1,
                            this.callFlags(call, count),
                            this.calledWith(term, call),
                        );
                    continue;
                }
                if (this.language.sharesNames && this.isPlain(name.text, binding) && !this.callOf(node)) continue;
            }
            const call = node.type ? this.callOf(node) : null,
                isNarrowed = !isMember && !value && this.lookup(name.text, node.scope, node.startIndex)?.isNarrowed;
            const term = value
                ? this.ask(value, this)
                : isSend
                  ? this.called(node)
                  : isNarrowed
                    ? this.meant(node, false)
                    : this.of(node);
            // An unknown receiver still leaves the name of the called method to go by.
            const named = term ?? (isMember && call ? this.add(["get", null, name.text]) : null),
                known = call ? this.calledWith(named, call) : named;
            if (known == null || (this.reopened.has(name) && this.isOwn(known))) continue;
            const line = name.startPosition.row + 1;
            if (call && this.language.callKwArgs) {
                const kw = this.language.callKwArgs(call);
                if (kw?.length) (this.callKwArgs ??= Object.create(null))[`${source}\0${line}\0${known}`] = kw;
            }
            const noGuess =
                isMember && this.language.canGuessMember && !this.language.canGuessMember(node) ? USE.NO_GUESS : 0;
            const flags =
                (isCall ? USE.CALL : this.callFlags(call, count)) |
                (isMember ? USE.MEMBER : 0) |
                (isType ? USE.TYPE : 0) |
                noGuess |
                useFlags;
            add(source, line, flags, known);
        }
        return Object.fromEntries(uses);
    }

    /** Whether a term is a definition of this file, or one inside it. */
    isOwn(term) {
        const [op, of] = this.list[term];
        return op === "get" ? of !== null && this.isOwn(of) : op === "def";
    }

    /** The definitions of each namespace of the file. */
    namespaces() {
        const spaces = new Map(),
            add = (space, suffix) => {
                if (suffix !== undefined) (spaces.get(space) ?? spaces.set(space, new Set()).get(space)).add(suffix);
            };
        for (const { isSpace, namespace, names, definitions, fullName, suffix } of this.scopes) {
            if (fullName) add(fullName.slice(0, Math.max(0, fullName.lastIndexOf("."))), suffix);
            // It can have nothing but names for other types.
            if (isSpace && namespace && !spaces.has(namespace)) spaces.set(namespace, new Set());
            if (isSpace)
                for (const one of [...definitions, ...[...names.values()].flat().map((binding) => binding.suffix)])
                    add(namespace, one);
        }
        return Object.fromEntries([...spaces].map(([name, suffixes]) => [name, [...suffixes]]));
    }
}

/**
 * The definitions of a file: the part of each id after "#", by the syntax node of the definition and by the node of its
 * name.
 */
export class Definitions {
    constructor(path) {
        Object.assign(this, { path, byDeclaration: new Map(), byName: new Map(), suffixes: new Set() });
    }

    add(id, node, name) {
        const suffix = id.slice(this.path.length + 1);
        this.suffixes.add(suffix);
        if (!this.byDeclaration.has(node)) this.byDeclaration.set(node, suffix);
        if (name) this.byName.set(name, suffix);
    }
}

/**
 * The types and uses of a file, as an edge of its result. When they can't be read, other files still find its
 * definitions.
 */
export function readUses(root, lang, language, definitions, imports) {
    const collector = new Collector(language, definitions, imports),
        { path } = definitions,
        result = {};
    let types = { terms: [], defs: {}, uses: {} };
    try {
        types = collectTypes(root, collector);
    } catch (error) {
        result.warning = `${path}: indexed without its uses — ${error.message}`;
    }
    if (language.visibleSpaces)
        Object.assign(types, { namespace: collector.namespace, namespaces: collector.namespaces() });
    if (language.packageName) types.packageName = language.packageName(root) ?? null;
    types.imports = Object.fromEntries(imports);
    return { ...result, edge: { source: path, relation: "uses", file: path, lang, types } };
}

function collectArgMembers(terms) {
    const byFn = new Map();
    for (let i = 0; i < terms.length; i++) {
        const t = terms[i];
        if (!t || t[0] !== "get" || typeof t[1] !== "number" || typeof t[2] !== "string") continue;
        const recv = terms[t[1]];
        if (!recv || recv[0] !== "arg") continue;
        const [, suffix, idx] = recv;
        let byIdx = byFn.get(suffix);
        if (!byIdx) byFn.set(suffix, (byIdx = new Map()));
        let set = byIdx.get(idx);
        if (!set) byIdx.set(idx, (set = new Set()));
        set.add(t[2]);
    }
    return byFn;
}

function termReferencesArg(terms, root, seen = new Set()) {
    if (typeof root !== "number" || seen.has(root)) return false;
    seen.add(root);
    const t = terms[root];
    if (!t) return false;
    if (t[0] === "arg") return true;
    for (let i = 1; i < t.length; i++) {
        const p = t[i];
        if (typeof p === "number" && termReferencesArg(terms, p, seen)) return true;
        if (Array.isArray(p) && p.some((x) => typeof x === "number" && termReferencesArg(terms, x, seen))) return true;
    }
    return false;
}

/** Keeps incremental `visible()` aware of usage-driven param signatures whenever a function's return type depends on them. */
function recordReturnedArgMembers(terms, defs) {
    const byFn = collectArgMembers(terms);
    if (!byFn.size) return;
    for (const [suffix, byIdx] of byFn) {
        const fact = defs[suffix];
        if (!fact || fact.type == null || !termReferencesArg(terms, fact.type)) continue;
        fact.argMembers = Object.fromEntries([...byIdx].map(([idx, set]) => [String(idx), [...set].sort()]));
    }
}

function collectTypes(root, collector) {
    const { language } = collector;
    collector.hasErrors = root.hasError;
    collector.hidden = language.hidden?.(root.tree.source) ?? [];
    collector.ranges = root.hasError ? language.namespacesIn?.(root.tree.source) : null;
    collector.walk(root, Object.assign(collector.open("module", null, ""), { node: root }));
    const parents = collector.implemented(),
        defs = collector.facts(),
        uses = collector.uses(),
        methods = Object.create(null);
    for (const { generic, suffix, of } of collector.implementing)
        (methods[generic] ??= []).push([suffix, collector.ask(of, collector)]);
    for (const [, parent, line, relation] of parents) if (relation) (uses[""] ??= []).unshift(line, relation, parent);
    const [stars, globalStars, shared] = ["stars", "globalStars", "shared"].map((key) =>
        collector.askAll(collector[key]).filter(isSome),
    );
    for (const [term, read] of collector.later) collector.list[term] = read();
    if (collector.hasArgTerms) recordReturnedArgMembers(collector.list, defs);
    const some = {
        parents: parents.map((one) => one.slice(0, 3)),
        stars,
        globalStars,
        shared,
        methods,
        names: collector.names,
        includes: [...collector.includes],
        ...(collector.callKwArgs ? { callKwArgs: collector.callKwArgs } : {}),
    };
    return {
        terms: collector.list,
        defs,
        uses,
        ...(root.hasError ? { hasErrors: true } : {}),
        ...Object.fromEntries(Object.entries(some).filter(([, values]) => Object.keys(values).length)),
    };
}
