/**
 * Works out what the terms of `terms.js` stand for, on the definitions of the whole repository. A value is one of
 *
 *   { node }                  a definition itself: a function, a class, a variable, or a file as a module.
 *                             With `overloads`, the function is one of several that the name can mean. A member also
 *                             has `owner`, the class it was found on, and `receiver`, the value it was read from.
 *   { node, isInstance }      a value whose type is that class
 *   { isOutside }             something from outside the repository, with its `name` where that is known, or a
 *                             `package` that is only a folder
 *   { space, file }           a namespace, as `file` sees it, with a `node` where it has a definition
 *   { param, bound }          a type parameter, or a value of it with `isInstance`
 *   { signature, file }       a function type or a function without a definition of its own, with the `owner` or the
 *                             function (`passedTo`) whose type arguments it uses
 *   { tuple }, { members }    values inside values. A list with members can also have the `name` of an outside class.
 *   { anyOf }                 one of several values
 *   { node, called }          a definition, and a function for what a call of the same name means if that is something
 *                             else
 *
 * An outside type that is written as a type has `isType`: a member of it is a type inside it, or of the package that it
 * names.
 * Classes and outside types can carry `args`, their type arguments, and what is called can carry `given`, the arguments
 * of the call. A member of an outside value has `from`, that value, and `isResult` when it is known what a call of the
 * member gives.
 * One that can be any of several functions with the same result has that as `result`. The value of a field has
 * `isField`.
 *
 * Where a language tells them apart, a value has `pointers`, the number of pointers to it, and `isConst` when it can't
 * be changed.
 *
 * `null` means unknown: a caller may still guess by name, but not for something from outside the repository.
 */
import { pushMap } from "../../util/paths.js";
import { Overloads } from "./overloads.js";
import { guessed } from "./outside.js";
import { FUNCTION_KINDS, MAX_NESTING, NO_CALL, own, WHOLE } from "./terms.js";

export { FUNCTION_KINDS, MAX_NESTING, own };

/** Common stdlib/collection member names that alone do not identify a repository class. */
const TRIVIAL_MEMBERS = new Set([
    "length",
    "size",
    "tostring",
    "valueof",
    "push",
    "pop",
    "shift",
    "unshift",
    "map",
    "filter",
    "foreach",
    "reduce",
    "find",
    "some",
    "every",
    "includes",
    "indexof",
    "slice",
    "splice",
    "concat",
    "join",
    "split",
    "trim",
    "strip",
    "lower",
    "upper",
    "replace",
    "startswith",
    "endswith",
    "format",
    "encode",
    "decode",
    "keys",
    "values",
    "items",
    "entries",
    "get",
    "set",
    "setdefault",
    "has",
    "add",
    "delete",
    "remove",
    "append",
    "extend",
    "insert",
    "count",
    "index",
    "update",
    "copy",
    "clear",
    "open",
    "close",
    "read",
    "write",
    "next",
    "then",
    "catch",
    "finally",
]);

export const OUTSIDE = Object.freeze({ isOutside: true });
const ACTIVE = Symbol("active");
/** Terms inside terms, before the stack of JavaScript ends. What is deeper is worked out by itself first. */
const MAX_DEPTH = 200;
class TooDeep {
    constructor(file, term) {
        Object.assign(this, { file, term });
    }
}
const CLASS_KINDS = new Set(["class", "struct", "interface", "trait", "enum", "type", "object", "module"]);
export const HOLDER_KINDS = new Set(["field", "variable", "constant"]);
export const isExportedModuleValue = (node) =>
    Boolean(node && !node.owner && node.exported && HOLDER_KINDS.has(node.kind));

export function withValueNode(value, valueNode) {
    if (!value || !valueNode) return value;
    if (value.anyOf) return { ...value, anyOf: value.anyOf.map((one) => withValueNode(one, valueNode)) };
    if (value.valueNode || (value.node === valueNode && !value.isInstance && !value.isResult)) return value;
    return { ...value, valueNode };
}

function clearValueNode(value) {
    if (!value) return value;
    if (value.anyOf) {
        const changed = value.anyOf.some((one) => one?.valueNode);
        return changed ? { ...value, anyOf: value.anyOf.map(clearValueNode) } : value;
    }
    return value.valueNode ? { ...value, valueNode: undefined } : value;
}

function clearMatchingValueNode(value, holder) {
    if (!value || !holder) return value;
    if (value.anyOf) {
        const changed = value.anyOf.some((one) => one?.valueNode === holder);
        return changed ? { ...value, anyOf: value.anyOf.map((one) => clearMatchingValueNode(one, holder)) } : value;
    }
    return value.valueNode === holder ? { ...value, valueNode: undefined } : value;
}

const ownValueNodeOf = (value) =>
    value?.valueNode ?? (isExportedModuleValue(value?.node) && !value.isInstance ? value.node : null);
const MAX_ALIAS_STEPS = 8;
/** What a mixin of very many classes expects from them says nothing about who is called. */
const MAX_USERS = 24;

/** What a type can have other types for. See `Declare.parent`. */
const ROLES = ["parents", "wrappers", "metatypes", "userMetatypes"];

export const isClass = (node) => CLASS_KINDS.has(node.kind);

const isFunction = (value) => Boolean(value?.node) && !value.isInstance && FUNCTION_KINDS.has(value.node.kind);

/**
 * What an unknown member of a list, a map or a promise from outside gives can be a value of one of its type arguments.
 */
const passedOn = (value) => (value.args ? { ...value, isPassedOn: true } : value);
/**
 * One of the type arguments of a value. If that can itself be the argument, what it is about to give can be an element
 * of it.
 */
const argumentIn = (of, arg) => (of.isPassedOn && arg?.isOutside ? passedOn(arg) : arg);
/**
 * What a type with several type arguments that is no map holds is likely one from the repository, as in
 * `Repository<Order, int>`.
 */
const PAIRED =
    /(?:array|cache|collection|dict|dictionary|entry|hash|hashtable|list|lookup|map|mapping|pair|record|result|tuple)$/i;
function singled(value) {
    if (!(value?.args?.length > 1) || !value.args[0]?.node || !value.name || PAIRED.test(value.name)) return value;
    const found = value.args.filter((arg) => arg?.node).map((arg) => guessed(arg, true));
    return { ...value, args: [found.length > 1 ? { anyOf: found } : found[0]] };
}

/**
 * A field or variable of the repository with a value from outside, such as `int width;`, or with one of several. It
 * hides other things with that name.
 */
const asField = (value) => (value?.isOutside || value?.anyOf ? { ...value, isField: true } : value);

/**
 * The same with the pointers of another value too. What a pointer points to can be changed, also when the pointer
 * can't.
 */
function reshaped(value, { pointers, isConst, reference } = {}) {
    if (!value || !(pointers || isConst || reference)) return value;
    return {
        ...value,
        pointers: (value.pointers ?? 0) + (pointers || 0),
        isConst: value.isConst || (isConst && !value.pointers),
        reference: reference ?? value.reference,
    };
}

/** The term of a parameter. A single one can be there for all arguments, as in `(...args)`. */
function parameterAt(position, params, names, self, rest) {
    if (position === "this") return self;
    if (typeof position === "string") return params[names?.indexOf(position)];
    if (rest !== undefined && position >= rest) return params[rest] ?? null;
    return position < params.length || params.length === 1 ? params.at(Math.min(position, params.length - 1)) : null;
}

export class Evaluator {
    /** `index` finds nodes by id and by name, and `modules` follows imports. See `links.js`. */
    constructor(index) {
        this.index = index;
        this.depth = 0;
        this.cycle = Infinity;
        this.partial = [];
        this.waiting = [];
        this.expanding = new Set();
        this.members = new Map();
        this.wholes = new Map();
        this.homes = new Map();
        this.outsides = new Map();
        this.known = new Map();
        this.relatives = new Map(ROLES.map((role) => [role, new Map()]));
        this.factsOf = new Map();
        this.inferredParams = null;
        this.mros = new Map();
        this.choice = new Overloads(this);
    }

    /**
     * The value of a term, or null when it is unknown. Each term is worked out once. A term that depends on itself is
     * what it is without that: `x = x.next || first`. For the others on such a circle a part is missing until the first
     * one is known, so they are worked out again when asked for.
     */
    evaluate(file, term) {
        if (term == null) return null;
        const known = file.values[term];
        if (known !== undefined) {
            this.cycle = Math.min(this.cycle, file.depths[term]);
            return known === ACTIVE ? null : known;
        }
        if (this.depth >= MAX_DEPTH) throw new TooDeep(file, term);
        file.values[term] = ACTIVE;
        file.depths[term] = this.depth++;
        const around = this.cycle; // A circle that an earlier part of the same term is on says nothing about this part.
        this.cycle = Infinity;
        const start = this.partial.length;
        let value;
        try {
            value = this.read(file, file.terms[term]) ?? null;
        } catch (error) {
            file.values[term] = undefined;
            if (--this.depth > 0 || !(error instanceof TooDeep)) throw error;
            return this.inSteps(file, term, error);
        }
        if (this.cycle >= --this.depth) {
            this.cycle = Infinity;
            this.forget(start);
        } else this.partial.push([file, term]);
        file.values[term] = value;
        file.depths[term] = this.cycle; // Whoever reads a value with a missing part is on that circle too.
        this.cycle = Math.min(this.cycle, around);
        return value;
    }

    /** Works out a term after the one that was too deep inside it, as in a chain of a hundred calls. */
    inSteps(file, term, deep) {
        this.cycle = Infinity;
        this.forget(0);
        if (this.waiting.some((one) => one.file === file && one.term === term)) {
            // The deep one needs this one too.
            file.depths[term] = Infinity;
            return (file.values[term] = null);
        }
        this.waiting.push({ file, term });
        this.evaluate(deep.file, deep.term);
        this.waiting.pop();
        return this.evaluate(file, term);
    }

    /** What `work` gives, from `cache` when it has that. */
    once(cache, key, work) {
        return cache.get(key) ?? this.settled(work, (value) => cache.set(key, value));
    }

    /** What `work` gives. `keep` gets it too, unless a part of it is not known yet. */
    settled(work, keep) {
        const around = this.cycle;
        this.cycle = Infinity;
        const value = work();
        if (this.cycle === Infinity) keep(value);
        this.cycle = Math.min(this.cycle, around);
        return value;
    }

    forget(start) {
        for (const [file, term] of this.partial.splice(start)) file.values[term] = undefined;
    }

    read(file, [op, a, b, c]) {
        const of = (term) => this.evaluate(file, term),
            each = (term, step) =>
                this.each(of(term), (value) => guessed(step(value), value?.isGuess || value?.isPassedOn));
        switch (op) {
            case "def":
                return this.sized(file, this.sharing(file, this.definition(file, a), b));
            case "name":
                return this.sized(file, this.sharing(file, this.index.free(this, file, a, b, c), b));
            case "global":
                return this.sized(file, this.index.global(this, file, a));
            case "self":
                return this.with(
                    { ...this.definition(file, a), isInstance: !b, isSelf: true, isOfUsers: b === "users" },
                    this.conditions(this.index.node(`${file.path}#${a}`)),
                );
            case "super":
                return { ...this.definition(file, a), isInstance: !b, skipsOwn: true };
            case "above":
                return each(a, (value) => value && { ...value, isInstance: true, skipsOwn: true });
            case "methods": {
                const all = this.index.methods(file, a),
                    called = ({ given }) => this.anyOf(this.reached(all, given).map((node) => ({ node })));
                return b === undefined
                    ? this.anyOf(all.map(({ node }) => ({ node, called })))
                    : each(b, (value) => this.methodFor(all, this.held(value)));
            }
            case "package":
                return this.index.package(a);
            case "foreign":
                return this.index.foreign(this, file, a);
            case "param":
                return { param: a, bound: of(b) };
            case "arg":
                return this.inferredParams?.get(`${file.path}#${a}`)?.[b] ?? null;
            case "known": {
                const v = of(a);
                return v && !v.isOutside ? v : null;
            }
            case "literal":
                return a ? { isOutside: true, name: a, ...(b ? { isConstant: true } : {}) } : OUTSIDE;
            case "shorthand":
                return { shorthand: a };
            case "get":
                return each(a, (value) =>
                    this.sized(file, this.sharing(file, this.memberFor(file, value, b, Boolean(c)), Boolean(c))),
                );
            case "key": {
                const type = this.unaliased(this.held(of(a)));
                if (type?.isOutside && (type.name === "map" || type.name === "slice")) return of(b);
                return each(a, (value) => this.sized(file, this.memberFor(file, value, c)));
            }
            case "call":
                return each(a, (value) => (c ? this.made(value, b) : this.result(value, b)));
            case "extended": {
                const value = of(a),
                    added = { members: b, file, isOpen: !value, ...(c ? { overrides: true } : {}) };
                const chain = (prev, next) => (prev ? { ...prev, added: chain(prev.added, next) } : next);
                return value ? { ...value, added: chain(value.added, added) } : added;
            }
            case "given": {
                const [inner, all, count, isType] = file.terms[a],
                    give = (value) => this.adding(value, { given: { file, args: b, labels: c } });
                return inner === "first" && !isType
                    ? this.firstOf(
                          all.map((term) => this.each(of(term), give)),
                          count,
                      )
                    : this.each(of(a), give);
            }
            case "mapped":
                return each(a, (value) =>
                    value?.isOutside && !value.isDeclared
                        ? { isOutside: true, name: value.from?.name && c, args: [of(b)] }
                        : value,
                );
            case "new":
                return each(a, (value) => (b ? this.exactly(value) : this.instance(value)));
            case "guess":
                return b
                    ? this.oneOf(of(a)?.anyOf ?? [of(a)])
                    : each(a, (value) => (value?.isOutside && !value.args ? null : guessed(value, true)));
            case "item":
                return each(a, (value) =>
                    c != null && isFunction(value) ? this.with(value, [of(c)]) : this.item(value, file, b),
                );
            case "at":
                return each(a, (value) => this.at(value, b));
            case "class":
                return each(a, (value) => {
                    const type = this.unaliased(this.held(value));
                    return type && { ...type, isInstance: false };
                });
            case "promise": {
                const inner = of(a);
                return inner?.isPromise ? inner : { isOutside: true, isPromise: true, args: [inner] };
            }
            case "awaited":
                return each(a, (value) => (value?.isPromise ? this.instance(value.args[0]) : value));
            case "nullable":
                return each(a, (value) => value && { ...value, isNullable: true });
            case "itself":
                return each(a, (value) => (value?.node && !value.isInstance ? { ...value, isItself: true } : value));
            case "referred":
                return each(a, (value) => {
                    const held = this.held(value);
                    return held?.isInstance || held?.isOutside ? reshaped(held, { reference: b }) : value;
                });
            case "shaped":
                return each(a, (value) => this.shaped(value, b, Boolean(c)));
            case "with": {
                const type = this.sized(file, of(a), b.length),
                    args = b.map(of);
                return this.with(type, c && type?.isOutside ? args.toReversed() : args);
            }
            case "narrowed":
                return this.narrowed(this.instance(of(a)), of(b));
            case "except":
                return this.except(of(a), of(b));
            case "first":
                return c ? this.firstType(a.map(of)) : this.firstOf(a.map(of), b);
            case "otherwise":
                return this.otherwise(of(a), () => of(b));
            case "classed": {
                const value = of(a),
                    type = of(b);
                return value?.members ? { ...value, name: type?.name } : type;
            }
            case "under":
                return each(a, (value) =>
                    value?.node && this.outsideParents(value).some(({ name }) => name?.endsWith(b)) ? value : null,
                );
            case "constant": {
                const type = of(b)?.node;
                return type?.kind === "enum" && this.termsOf(type, "fields", c).length ? { node: type } : of(a);
            }
            case "any":
                return this.anyOf(a.map(of));
            case "parameter":
                return this.each(of(a), (value) =>
                    guessed(this.parameter(value, b, c), value?.isGuess || value?.from?.isPassedOn),
                );
            case "module":
                return this.index.module(this, file, a, b);
            case "function":
                return { signature: { params: a, result: b, ...c }, file };
            case "tuple":
                return { tuple: a.map(of), names: b };
            case "object":
                return { members: a, file, isOpen: b === 1, ...(b === 2 ? { isClosed: true } : {}) };
        }
        throw new Error(`unknown term: ${op}`);
    }

    definition(file, suffix) {
        const node = this.index.node(suffix ? `${file.path}#${suffix}` : file.path);
        return node ? { node: this.index.whole(node) } : null;
    }

    /**
     * The type or function with this many type parameters, where a name alone can mean several: `Result` and
     * `Result<T>`.
     */
    sized(file, value, size) {
        if (!file.language.countsTypes || value?.isInstance) return value;
        if (!value?.node || !isClass(value.node)) return size ? this.adding(value, { typeCount: size }) : value;
        const fits = (node) => this.sizeOf(node) === (size ?? 0),
            node = fits(value.node) ? null : this.index.closest(file, this.index.alike(value.node).filter(fits));
        return node ? { ...value, node: this.index.whole(node) } : value;
    }

    sizeOf(node) {
        return this.facts(node)?.typeParams?.length ?? 0;
    }

    /** Of a type and a value with the same name, the one that is meant: `const Shape: Shape`. */
    sharing(file, value, isType) {
        if (!file.language.typeNames || !value?.node || value.isInstance) return value;
        const fits = ({ kind }) => (isType ? CLASS_KINDS.has(kind) : !/^(?:interface|type|module)$/.test(kind));
        if (fits(value.node)) return value;
        const node = this.index.variants(value.node).find(fits);
        return node ? { ...value, node } : value;
    }

    /** The same for a name in the place of a type, which is no member with the name of its type: `Tag Tag { get; }`. */
    firstType(values) {
        const types = values.filter((value) => value && !value.isInstance && (!value.node || isClass(value.node)));
        return types.find((type) => !type.isOutside || type.isField) ?? types.at(-1) ?? null;
    }

    firstOf(values, count) {
        const all = values.filter((value) => value && !this.refuses(value, count)),
            hiding = all.findIndex((value) => value.isField);
        const fitting = hiding < 0 ? all : all.slice(0, hiding + 1);
        return (
            fitting.find((v) => !v.isOutside && !v.isInferred) ??
            fitting.find((v) => !v.isOutside) ??
            fitting.find((v) => v.name || v.from?.args?.some((arg) => arg && !arg.isOutside)) ??
            fitting.find((v) => v.args) ??
            fitting[0] ??
            values.find((v) => v) ??
            null
        );
    }

    otherwise(value, instead) {
        return value && (!value.isOutside || value.isDeclared) ? value : (instead() ?? value);
    }

    anyOf(values) {
        const all = values.flatMap((value) => value?.anyOf ?? value ?? []),
            isSame = (a, b) => a === b || (a.isInstance && b.isInstance && a.node === b.node && !a.args && !b.args);
        const inside = all.filter(
            (value, i) => !value.isOutside && !all.some((other, j) => j < i && isSame(other, value)),
        );
        return inside.length > 1
            ? { anyOf: inside }
            : (inside[0] ?? all.find((v) => v.args?.some(Boolean)) ?? all[0] ?? null);
    }

    each(value, step) {
        return value?.anyOf ? this.anyOf(value.anyOf.map(step)) : step(value);
    }

    /** What already is of the type stays what it is, with its type arguments. */
    narrowed(value, before) {
        return value?.node ? (this.parted(before, value)[0] ?? { ...value, before }) : (before ?? value);
    }

    except(value, type) {
        return type?.node ? (this.parted(value, type)[1] ?? value) : value;
    }

    /** Of the types that a value can have, those that are of this type, and the others. */
    parted(value, type) {
        const { node } = this.unaliased(type) ?? {},
            of = this.unaliased(this.held(value)),
            all = of?.anyOf ?? (of ? [of] : []);
        const { true: found = [], false: others = [] } = Object.groupBy(all, (one) =>
            this.lineage(one).some((parent) => parent.node && parent.node === node),
        );
        return [found, others].map((some) => this.anyOf(some));
    }

    with(value, args) {
        return args ? this.adding(value, { args }) : value;
    }

    /** A value with what a call adds to it. What is called can be something else than the value itself. */
    adding(value, more) {
        return (
            value && {
                ...value,
                ...more,
                ...(value.called
                    ? { called: (use, count) => this.each(value.called(use, count), (one) => this.adding(one, more)) }
                    : {}),
            }
        );
    }

    /** A variable of a module or a field of a class, without a definition of its own. */
    field(file, suffix, name) {
        const term = own(own(file.defs, suffix)?.fields, name);
        return term === undefined ? null : asField(this.evaluate(file, term));
    }

    /** The terms that the parts of a type give for a role, such as its parents, or for one of its fields. */
    termsOf(node, key, name) {
        if (!this.wholes.has(node)) {
            const terms = new Map(),
                add = (id, file, term) => pushMap(terms, id, { file, term });
            for (const { file, fields = {}, ...facts } of this.index
                .parts(node)
                .map((part) => this.facts(part))
                .filter(Boolean)) {
                for (const role of ROLES) for (const term of facts[role] ?? []) add(role, file, term);
                for (const [field, term] of Object.entries(fields)) add(`fields.${field}`, file, term);
            }
            this.wholes.set(node, terms);
        }
        return this.wholes.get(node).get(name === undefined ? key : `${key}.${name}`) ?? [];
    }

    /** What is known about a definition: `{ file, type, params, parents, … }`, with the terms of its own file. */
    facts(node) {
        let facts = this.factsOf.get(node);
        if (facts === undefined) {
            const file = this.index.file(node.path);
            this.factsOf.set(
                node,
                (facts = file ? { file, ...own(file.defs, node.id.slice(node.path.length + 1)) } : null),
            );
        }
        return facts;
    }

    paramOf(value) {
        if (value?.param !== undefined) return value;
        if (value?.node && !value.isInstance && HOLDER_KINDS.has(value.node.kind)) {
            const facts = this.facts(value.node);
            if (facts?.type != null && facts.file?.terms?.[facts.type]?.[0] === "param")
                return this.evaluate(facts.file, facts.type);
        }
        return null;
    }

    hasParameter({ args }, depth = 0) {
        return (
            depth < MAX_NESTING &&
            Boolean(
                args?.some(
                    (arg) =>
                        arg &&
                        (Boolean(this.paramOf(arg)) ||
                            arg.signature ||
                            arg.isSelf ||
                            this.hasParameter(arg, depth + 1)),
                ),
            )
        );
    }

    /** A type parameter becomes the type argument of the class that the member was found on. */
    substitute(value, { owner, receiver = owner?.isFor, called } = {}) {
        if (!value) return null;
        if (value.anyOf) {
            const sub = this.each(value, (one) => this.substitute(one, { owner, receiver, called }));
            return value.added && sub ? { ...sub, added: value.added } : sub;
        }
        if (value.isSelf && receiver && (!owner?.node || value.node === owner.node))
            return { ...receiver, isInstance: value.isInstance, skipsOwn: false, pointers: value.pointers };
        const paramVal = this.paramOf(value);
        if (paramVal) {
            const argument = (of) =>
                of?.args?.[
                    typeof paramVal.param === "number"
                        ? paramVal.param
                        : this.facts(of.node)?.typeParams?.indexOf(paramVal.param)
                ];
            const found = argument(called) ?? argument(owner) ?? argument(owner?.owner);
            return found ? reshaped(paramVal.isInstance ? this.instance(found) : found, value) : value;
        }
        if (value.signature && (owner || called) && !value.owner && !value.passedTo)
            return { ...value, owner, receiver, passedTo: called };
        // A class inside a generic class knows the type arguments of the outer one.
        if (value.node && value.owner && value.owner.node === owner?.node && isClass(value.node))
            value = { ...value, owner };
        return this.hasParameter(value)
            ? { ...value, args: value.args.map((arg) => this.substitute(arg, { owner, receiver, called })) }
            : value;
    }

    /**
     * What a definition holds: the value of a variable, or the result of a property. That can be another variable, also
     * one `before` it.
     */
    held(value, before = []) {
        if (value?.added) return value;
        if (value?.anyOf && before.length) return this.each(value, (one) => this.held(one, before));
        if (!value?.node || value.isInstance || value.node.kind === "file" || isClass(value.node)) return value;
        const holder = value.valueNode ?? (isExportedModuleValue(value.node) ? value.node : null);
        const facts = before.length < MAX_ALIAS_STEPS && !before.includes(value.node) ? this.facts(value.node) : null,
            { isConst } = value.receiver ?? {};
        const held =
            value.holds ??
            (facts ? reshaped(this.substitute(this.evaluate(facts.file, facts.type), value), { isConst }) : null);
        // A variable can hold the value of another one, and a property give that of another property.
        const isFound = FUNCTION_KINDS.has(held?.node?.kind) && !(held.owner && FUNCTION_KINDS.has(value.node.kind));
        const resolved = isFound ? held : this.held(held, [...before, value.node]);
        return holder && resolved ? withValueNode(resolved, holder) : resolved;
    }

    /** Replaces a type by the type it is another name for. */
    unaliased(value) {
        for (let i = 0, next; i < MAX_ALIAS_STEPS && (next = this.aliased(value)) !== undefined; i++) value = next;
        return value;
    }

    /** The type that this one is another name for, or undefined. */
    aliased(value) {
        const facts = value?.node && isClass(value.node) ? this.facts(value.node) : null;
        if (facts?.alias == null) return undefined;
        const target = this.substitute(this.evaluate(facts.file, facts.alias), { owner: value });
        return reshaped(value.isInstance ? this.instance(target) : target, value);
    }

    /** A value with so many more pointers to it. Without a pointer, `*users` can be anything. */
    shaped(value, pointers, isConst) {
        const held = this.held(value);
        if (held?.node && !isClass(held.node)) return value;
        return pointers < 0 && (held?.node || held?.args) && !(this.unaliased(held)?.pointers > 0)
            ? null
            : reshaped(held, { pointers, isConst });
    }

    instance(value) {
        if (value?.anyOf) return this.each(value, (one) => this.instance(one));
        // An element of `[open, close]` is a function.
        if (FUNCTION_KINDS.has(value?.node?.kind) && !value.owner) return value;
        const type = this.held(value);
        if (type?.anyOf) return this.instance(type);
        if (type?.isOutside && type.isInstance === false) return { ...type, isInstance: undefined };
        if (type?.node && HOLDER_KINDS.has(type.node.kind)) return type;
        return (type?.node || type?.param !== undefined) && !type.isInstance && !type.isItself
            ? { ...type, isInstance: true, added: undefined }
            : type;
    }

    /**
     * What `new` gives, or without a count `User.prototype`. A function that returns nothing makes a value with the
     * members that are assigned to it.
     */
    made(value, count) {
        if (value?.isOutside) return this.instance(value); // A new map is not one of its values.
        const maker = isFunction(value) ? value : this.held(value),
            result = isFunction(maker) && count == null ? null : this.result(value, count);
        return isFunction(maker)
            ? this.otherwise(result, () => ({ node: maker.node, isInstance: true, isExact: true }))
            : result;
    }

    exactly(value) {
        const instance = this.instance(value);
        return instance?.isInstance || instance?.isOutside
            ? { ...instance, isExact: true, isPassedOn: false }
            : instance;
    }

    /** The result of a call. Calling a class creates an instance. */
    result(value, count, before = [], depth = 0) {
        const res = this.resultRaw(value, count, before, depth);
        return clearValueNode(res);
    }

    resultRaw(value, count, before = [], depth = 0) {
        if (!value) return value;
        if (depth >= MAX_ALIAS_STEPS) return null;
        const instead = value.called?.(value, count);
        if (instead) {
            if (instead === value || (value.called && instead.called === value.called)) return null;
            return guessed(this.result(instead, count, before, depth + 1), instead.isGuess);
        }
        if (value.isResult)
            return value.byArgument && value.given
                ? value.byArgument(this.held(this.evaluate(value.given.file, value.given.args[0])), value.given)
                : value.result === null
                  ? null
                  : value;
        // `ArrayList<User>()` is a list, but `inject<User>()` can be a user.
        if (value.isOutside)
            return (
                value.result ??
                (value.from || !/^\p{Lu}/u.test(value.name)
                    ? passedOn({ ...this.instance(value), isRead: value.isGetter })
                    : this.instance(value))
            );
        if (value.anyOf) return this.each(value, (one) => this.result(one, count, before, depth + 1));
        if (value.param !== undefined)
            return before.includes(value) ? null : this.result(value.bound, count, [...before, value], depth + 1);
        if (value.isAccessor) return this.instance(this.held(value));
        if (value.node && !value.isInstance) return this.resultOfNode(value, count, before, depth);
        return this.resultOfCallable(value, count, before, depth);
    }

    resultOfNode(value, count, before, depth) {
        if (value.node.kind === "file") return OUTSIDE;
        if (isClass(value.node))
            return { ...this.instance(this.inferred({ ...value, isItself: false })), isExact: !value.isSelf };
        const [node, ...others] = this.overloads(value, count),
            { choosesByTypes } = this.index.file(value.node.path).language;
        if (others.length && !choosesByTypes)
            return this.oneOf(
                [node, ...others].map((one) =>
                    this.result({ ...value, node: one, overloads: [one] }, count, before, depth + 1),
                ),
            );
        if (!node) return this.index.file(value.node.path).language.hasExactArity ? null : OUTSIDE;
        value = this.inferred({ ...value, node });
        if (!FUNCTION_KINDS.has(value.node.kind)) {
            const held = this.held(value);
            if (held === value || (held?.node === value.node && !held.isInstance) || before.includes(value.node))
                return null;
            return this.result(held, count, [...before, value.node], depth + 1);
        }
        return this.resultOfCallable(value, count, before, depth);
    }

    resultOfCallable(value, count, before, depth) {
        const signatures = this.signaturesOf(value),
            all = signatures.length > 1 ? signatures.filter(({ params }) => params.length === count) : [];
        const given = this.oneOf(
            (all.length ? all : signatures).map((one) => this.substitute(this.evaluate(one.file, one.result), one)),
        );
        if (!signatures.length) {
            const member = this.callMember(value);
            return member ? this.result(member, count, before, depth + 1) : null;
        }
        return given?.isOutside ? { ...given, isDeclared: true } : given;
    }

    /** One of the results of several overloads. That is a guess, unless all have the same type. */
    oneOf(values) {
        if (values.length < 2) return values[0] ?? null;
        const all = values.flatMap((value) => value?.anyOf ?? value ?? []),
            isSame = (a, b) => a === b || (a.node ? a.node === b.node : Boolean(a.isOutside && b.isOutside));
        const types = all.filter((value, i) => !all.some((other, j) => j < i && isSame(other, value)));
        return types.length > 1 ? this.each(this.anyOf(types), (value) => guessed(value, true)) : this.anyOf(types);
    }

    /** The member that runs when an instance is called, or null. */
    callMember(value) {
        const type = this.unaliased(this.held(value)),
            name = type?.isInstance && type.node && this.index.file(type.node.path)?.language.callMember;
        return (name && this.memberOfClass(type, name)) || null;
    }

    /** The method that a function stands for when it is passed as this interface, or null. */
    onlyMethod(value) {
        const type = this.unaliased(this.held(value)),
            node = type?.isInstance && type.node ? this.index.onlyMethod(type.node) : null;
        return node && { node, owner: type, receiver: type };
    }

    /** Whether what a variable or property holds can be called. */
    isCallable(value) {
        return this.signaturesOf(this.held(value)).length > 0 || Boolean(this.callMember(value));
    }

    /**
     * A generic function or class with the type arguments that a call asks for: `twice { User() }` for `fun <T>
     * twice(block: () -> T)`.
     */
    inferred(value) {
        const { given } = value ?? {},
            names = given && value.node && !value.args?.every(Boolean) ? this.facts(value.node)?.typeParams : null;
        const [signature] = names ? this.signaturesOf(this.meant(value)) : [],
            places = signature && this.choice.places(signature, given);
        if (!places) return value;
        const pairs = places.map((place, i) => [
            this.evaluate(signature.file, signature.params[place]),
            this.evaluate(given.file, given.args[i]),
        ]);
        const args = names.map(
            (name, i) => value.args?.[i] ?? this.firstOf(pairs.map(([asked, one]) => this.matching(name, asked, one))),
        );
        return args.some(Boolean) ? { ...value, args } : value;
    }

    /** What a type parameter stands for when `value` is passed where the type `asked` is asked for. */
    matching(param, asked, value, depth = 0) {
        if (!asked || !value || value.shorthand || depth > MAX_NESTING) return null;
        const askedParam = this.paramOf(asked);
        if (askedParam)
            return askedParam.param === param
                ? reshaped(this.instance({ ...value, isItself: false }), { pointers: -asked.pointers })
                : null;
        if (asked.signature)
            return this.matching(
                param,
                this.evaluate(asked.file, asked.signature.result),
                this.result(value),
                depth + 1,
            );
        if (!this.hasParameter(asked)) return null;
        const type = this.lineage(value).find(
            (one) => one.args && (asked.node ? one.node === asked.node : one.isOutside),
        );
        return type
            ? this.firstOf(asked.args.map((arg, i) => this.matching(param, arg, type.args[i], depth + 1)))
            : null;
    }

    /** The function that runs in a call with labels: an overload, or a constructor of a class. */
    meant(value) {
        const { given } = value;
        if (!given?.labels || !value.node || value.isInstance) return value;
        if (!isClass(value.node)) {
            const [node] = this.overloads(value, given.labels.length);
            return node ? { ...value, node, overloads: [node] } : OUTSIDE;
        }
        const type = this.unaliased(value);
        const found =
            type?.node &&
            this.inherited(type, (owner) => {
                const [node] =
                    this.choice.fitting(
                        this.withHome(owner.node.name).get(owner.node) ?? [],
                        { owner, given },
                        given.labels.length,
                    ) ?? [];
                return node && { node, owner, given, overloads: [node] };
            });
        const facts = type?.node ? this.facts(type.node) : null;
        return (
            found ||
            (facts?.initializer === undefined
                ? type
                : { ...this.evaluate(facts.file, facts.initializer), owner: type, given })
        );
    }

    /** The types of a value, from its own to those of its distant parents. */
    lineage(value) {
        const types = [],
            queue = [value],
            seen = new Set();
        for (const one of queue) {
            const held = this.held(one),
                type = this.unaliased(held);
            if (held?.node && seen.has(held.node)) continue; // `type Tree = Leaf | Tree[]` contains itself.
            seen.add(held?.node);
            if (type?.anyOf) queue.push(...type.anyOf);
            else if (type?.param !== undefined) queue.push(type.bound);
            else if (
                type &&
                !types.some((known) =>
                    type.node
                        ? known.node === type.node
                        : !known.node && known.name === type.name && (type.name || !type.args),
                )
            ) {
                types.push(type);
                if (type.node)
                    queue.push(...this.parents(type.node).map((parent) => this.substitute(parent, { owner: type })));
                else if (type.isPassedOn)
                    queue.push(...type.args.toReversed().map((arg) => (arg?.isOutside ? passedOn(arg) : arg)));
                else queue.push(...this.index.conformances(type).flatMap(({ node }) => this.parents(node)));
            }
        }
        return types;
    }

    /** The member as code in `file` sees it, which can know it by another name or import it from elsewhere. */
    memberFor(file, value, name, isType) {
        const { accessors, hasExtensions } = file.language,
            found = this.member(value, name, file, isType);
        if (accessors && value && (!found || found.isOutside || this.isForeign(file, found))) {
            for (const other of accessors(name)) {
                const accessor = this.member(value, other, file);
                if (accessor?.owner && this.isForeign(file, accessor)) return { ...accessor, isAccessor: true };
            }
        }
        if (!hasExtensions || !value) return found;
        // A member comes before what is added to the type, unless it does not fit the call.
        const added = () => this.index.added(this, file, value, name),
            one = found && !found.isOutside ? found : added();
        return one?.node
            ? {
                  ...one,
                  called: (use, count) =>
                      this.fitsNot(one, use, count, found) ? (one === found ? added() : found) : null,
              }
            : (one ?? found);
    }

    /**
     * Whether a member can't be what the call `use` with `count` arguments means. What adds to a type that `has` such a
     * member must surely fit.
     */
    fitsNot(member, { given }, count, has) {
        const use = { ...member, given: given && { ...given, isSure: has?.isResult } };
        return HOLDER_KINDS.has(member.node.kind)
            ? !this.isCallable(member) && !this.accepting(use, count)
            : this.refuses(use, count);
    }

    /** The type that a function adds a member to. */
    extendedType(node) {
        const facts = this.facts(node);
        return this.unaliased(this.evaluate(facts.file, facts.extends));
    }

    /** How far the type that a function extends is from the first of these types, which `lineage` returns. */
    distance(types, node) {
        const { outsideTypes } = this.index.file(node.path).language,
            asked = this.extendedType(node);
        const type = asked?.param === undefined ? asked : (asked.bound ?? { isOutside: true, name: "Any" });
        const isSame = (one) =>
            type.node
                ? one.node === type.node
                : one.isOutside && (one.name === type.name || own(outsideTypes, one.name)?.includes(type.name));
        const at = type?.node || type?.isOutside ? types.findIndex(isSame) : -1;
        return at >= 0 ? at : type?.name === "Any" ? types.length : Infinity;
    }

    /**
     * One of these functions as a member of `value`. Type parameters can stand for a part of that: `fun <T>
     * List<T>.second(): T`.
     */
    extending(value, node, others) {
        const { typeParams } = this.facts(node);
        return {
            node,
            others,
            ...(typeParams
                ? { args: typeParams.map((param) => this.matching(param, this.extendedType(node), value)) }
                : {}),
        };
    }

    isForeign(file, { owner }) {
        return Boolean(owner) && this.index.file(owner.node.path).language !== file.language;
    }

    member(value, name, file, isType) {
        const recvValueNode = ownValueNodeOf(value);
        const found = this.memberRaw(value, name, file, isType);
        if (
            (!found || found.isOutside) &&
            value?.node &&
            !value.isInstance &&
            !this.checkingVariants?.has(value.node)
        ) {
            (this.checkingVariants ??= new Set()).add(value.node);
            try {
                for (const variant of this.index.variants(value.node)) {
                    if (variant === value.node) continue;
                    const hit =
                        variant.kind === "module"
                            ? this.memberOfClass({ node: variant }, name, file)
                            : variant.kind === "interface"
                              ? this.definitionOf(
                                    { node: variant },
                                    name,
                                    (node) => !(node.declaration && node.kind === "method"),
                                )
                              : HOLDER_KINDS.has(variant.kind) || FUNCTION_KINDS.has(variant.kind)
                                ? this.memberRaw({ node: variant }, name, file, isType)
                                : null;
                    if (hit && !hit.isOutside) return clearMatchingValueNode(hit, recvValueNode);
                }
            } finally {
                this.checkingVariants.delete(value.node);
            }
        }
        return clearMatchingValueNode(found, recvValueNode);
    }

    memberAdded(value, name, file, isType) {
        if (value.added.overrides) {
            const ownHit = this.member(value.added, name, file, isType);
            if (ownHit && !ownHit.isOutside) return ownHit.node ? { ...ownHit, receiver: value } : ownHit;
        }
        const hit = this.otherwise(this.member({ ...value, added: undefined }, name, file, isType), () =>
            this.member(value.added, name, file, isType),
        );
        return value.added.overrides && hit?.node ? { ...hit, receiver: value } : hit;
    }

    withBarrelFallback(barrelRoot, hit, name) {
        if ((!hit || hit.isOutside) && barrelRoot) return this.index.luau?.lookupBarrelMember(barrelRoot, name) ?? hit;
        return hit;
    }

    memberRaw(value, name, file, isType) {
        if (value?.barrelRoot && !value.node && !value.members && !value.added) {
            return this.index.luau?.lookupBarrelMember(value.barrelRoot, name, value.barrelPrefix) ?? OUTSIDE;
        }
        if (isType && value) {
            const modFile =
                (value.node ? this.index.file(value.node.path) : null) ??
                (value.file?.language.separateTypes ? value.file : null);
            if (modFile && modFile !== file && modFile.language.separateTypes) {
                return this.index.exported(this, modFile, name, undefined, "", true) ?? OUTSIDE;
            }
        }
        const barrelRoot = value?.barrelRoot ?? null;
        if (value?.added) return this.withBarrelFallback(barrelRoot, this.memberAdded(value, name, file, isType), name);
        const assigned = isFunction(value) && !value.receiver && this.memberOfClass(value, name);
        if (assigned) return assigned;
        const rawHeld = this.held(value);
        if (!rawHeld) return this.withBarrelFallback(barrelRoot, null, name);
        const held = rawHeld.valueNode ? clearValueNode(rawHeld) : rawHeld;
        if (held.added) return this.withBarrelFallback(barrelRoot, this.memberAdded(held, name, file, isType), name);
        if (held.anyOf)
            return this.withBarrelFallback(
                barrelRoot,
                this.each(held, (one) => this.member(one, name, file, isType)),
                name,
            );
        if (held.param !== undefined)
            return this.member(held.isInstance ? this.instance(held.bound) : held.bound, name, file, isType);
        if (held.members) {
            if (own(held.members, name) === undefined)
                return this.withBarrelFallback(barrelRoot, held.isClosed ? OUTSIDE : null, name);
            const hit = this.evaluate(held.file, held.members[name]);
            const isPlainObjField =
                Boolean(value?.node && !this.index.isModule(value.node) && !barrelRoot) &&
                held.file?.defs?.[""]?.exports?.[WHOLE] === undefined;
            const stored =
                isPlainObjField && (hit?.valueNode || (hit?.node && HOLDER_KINDS.has(hit.node.kind)))
                    ? this.adding(hit, { isStored: "field" })
                    : hit;
            return stored?.node && !stored.receiver && held.isClosed
                ? { ...stored, receiver: clearValueNode(value) }
                : stored;
        }
        if (held.space !== undefined) return this.index.fromSpace(this, held, name);
        if (held.package && !held.args)
            return this.index.module(this, held.file, held.file.language.submodule(held.package, name));
        if (held.isOutside) {
            if (held.args?.length && file?.language.derefWrappers?.test(held.name)) {
                const deref = this.member(this.instance(held.args[0]), name, file, isType);
                if (deref && !deref.isOutside) return deref;
            }
            return this.orForAll(this.memberOutside(held, name, file), held, name, file);
        }
        if (held.names?.includes(name)) return this.at(held, held.names.indexOf(name));
        if (held.tuple && /^\d+$/.test(name)) return this.at(held, name);
        // In Java, the component of a record is `user` inside and `user()` outside.
        if (held.signature?.params.length === 0) {
            const result = this.evaluate(held.file, held.signature.result);
            return result?.signature === held.signature ? null : this.member(result, name, file, isType);
        }
        if (!held.node) return OUTSIDE;
        if (this.index.isModule(held.node)) return this.index.inModule(this, held.node, name, undefined, isType);
        const found = this.memberOfClass(held, name, file);
        // A call can't mean a property such as `Count`, but the extension `Count()`, or in Java the method `count()`
        // beside the field.
        const added = () => this.outsideParents(held).map((type) => this.index.extension(this, type, name, file));
        if (HOLDER_KINDS.has(found?.node?.kind))
            return {
                ...found,
                called:
                    found.called ??
                    (() =>
                        this.isCallable(found)
                            ? null
                            : (this.definitionOf(held, name, ({ kind }) => FUNCTION_KINDS.has(kind)) ??
                              added().find((one) => one?.isAdded))),
            };
        if (found !== undefined) return found;
        if (held.before) return this.member(held.before, name, file);
        if (held.isNullable) return own(file?.language.outsideMembers, name)?.(held) ?? OUTSIDE;
        const outside = this.outsideParents(held),
            all = added(),
            at = all.findIndex(Boolean);
        if (at >= 0) return this.memberOutside(outside[at], name, file);
        const { runsOnNew } = this.index.file(held.node.path).language; // `UserMailer.welcome(user)`
        const ofNew =
            !held.isInstance && outside.some((type) => runsOnNew?.test(type.name))
                ? this.definitionOf({ ...held, isInstance: true }, name)
                : null;
        if (ofNew) return guessed(ofNew, true);
        // What a function makes can get members from anywhere.
        if (all.includes(null) || !outside.length)
            return this.orForAll(
                all.length || FUNCTION_KINDS.has(held.node.kind) || this.isOpen(held) ? null : OUTSIDE,
                held,
                name,
                file,
            );
        // Without a receiver, the name can also be that of a type.
        let outParent = outside[0];
        if (!outParent.args && this.index.file(held.node.path)?.language.isModuleTree) {
            const iterItem = this.rustIterItem(held, file);
            if (iterItem) outParent = { ...outParent, args: [iterItem] };
        }
        const member = { ...this.memberOutside(outParent, name, file), isRead: false };
        // What a class has from an outside parent, such as `User.find(1)` or `User.where(…)`, likely gives values of
        // the class.
        const isMaker = !held.isInstance && member.isOutside && !member.isResult;
        return this.orForAll(
            isMaker
                ? { result: passedOn({ isOutside: true, args: [guessed(this.instance(held), true)] }), ...member }
                : member,
            held,
            name,
            file,
        );
    }

    /**
     * A member from outside, or for a call that fits it a function that adds one to every type: `Also<T>(this T
     * value)`. That is a guess where a type can have its own.
     */
    orForAll(member, value, name, file) {
        if (member?.node || member?.called || member?.isResult) return member;
        if (!this.forAll) {
            const isForAll = (type) => (type?.param !== undefined ? !type.bound : type?.name === "object");
            this.forAll = new Map(); // To find them can itself ask for a member.
            for (const node of this.index.receiving())
                if (isForAll(this.homeType(node))) pushMap(this.forAll, node.name, node);
        }
        const isSeen = (type) =>
            type && (file?.path === type.path || (file && this.index.free(this, file, type.name, true)?.node === type));
        const all = this.forAll.get(name) ?? [],
            isOwn = value.node && !this.outsideParents(value).length;
        const seen = all.filter((node) => isSeen(this.index.container(node))),
            nodes = seen.length || !isOwn ? seen : all;
        if (!nodes.length) return member;
        const added = guessed(
            this.with({ node: nodes[0], overloads: nodes }, this.typesOfReceiver(nodes[0], value)),
            !isOwn || !seen.length,
        );
        return {
            ...(member ?? OUTSIDE),
            called: ({ given, typeCount }, count) =>
                count === undefined || this.accepting({ ...added, given, typeCount }, count) ? added : null,
        };
    }

    memberOutside(held, name, file) {
        const extension = this.index.extension(this, held, name, file);
        const called = ({ given }, count) => this.choice.added(extension, given, count);
        // In Rust, a unique repo trait impl on an outside type (`impl SinkError for io::Error`) also resolves
        // when passed as a function value (`.map_err(io::Error::error_message)`), not only on direct calls.
        if (
            extension?.isAdded &&
            file?.language.isModuleTree &&
            extension.overloads?.length === 1 &&
            this.index.named(name).some((one) => {
                const k = this.index.container(one)?.kind;
                return k === "interface" || k === "trait";
            })
        )
            return extension;
        // `list.Count` is another member than `list.Count()`.
        if (extension?.isAdded) return { ...this.definedOutside(held, name, file), called };
        if (extension && !extension.isInferred) return extension;
        return extension === undefined
            ? this.definedOutside(held, name, file)
            : (this.memberOfArgs(held, name) ?? extension);
    }

    /**
     * The members of a list are not those of its elements. Only what an unknown member gives can be an element, or a
     * list again.
     */
    definedOutside(of, name, file) {
        if (of.isType && of.isInstance === false) return { ...of, name }; // `java.util.Map` is a `Map`.
        if (of.isOutside && !of.args && !of.from && !of.name && file?.language.isModuleTree && /^[A-Z]/.test(name))
            return { isOutside: true, name };
        const held = {
            ...singled(this.instance(of)),
            called: undefined,
            isField: undefined,
            takes: undefined,
            isRead: undefined,
            typeCount: undefined,
        };
        const { outsideMembers, outsideTypes, hasExactTypes } = file?.language ?? {},
            known = own(outsideMembers, name)?.(held);
        const inside = of.isRead || !known ? this.memberOfArgs(held, name) : null,
            read = { isRead: true, isGetter: /^get\p{Lu}/u.test(name) };
        if (inside) return inside;
        if (known)
            return this.each(this.instance(held.args?.includes(known) ? argumentIn(held, known) : known), (one) => ({
                ...reshaped(one, { isConst: held.isConst }),
                isResult: true,
                from: held,
            }));
        if (hasExactTypes)
            return passedOn({
                isOutside: true,
                args: held.args,
                ...read,
                from: held.args ? held : { isOutside: true, args: [outsideMembers.get?.(held)] },
            });
        // Most members of a string give a string, but a member of a `UIView` can be anything.
        const isKnown = !outsideTypes || own(outsideTypes, held.name);
        return passedOn({
            ...held,
            ...read,
            name: isKnown ? held.name : undefined,
            from: held.args || (outsideTypes && isKnown) ? held : undefined,
        });
    }

    /** Whether a value can have members that only the subclasses of its type have, or the classes that take a trait. */
    isOpen(value) {
        if (!value?.node || !isClass(value.node)) return false;
        return (
            (value.isSelf && value.node.kind === "trait") ||
            Boolean(this.index.file(value.node.path)?.language.isDynamic)
        );
    }

    /**
     * The types from outside that a class builds on, as `List<User>` in `class Users : List<User>`. Those with type
     * arguments say most.
     */
    outsideParents(type) {
        // Those of the classes that take the mixin.
        if (type.isOfUsers && !type.isInstance) return [{ isOutside: true, name: type.node.name }];
        const outside =
            (type.args ? null : this.outsides.get(type.node)) ??
            this.lineage(type)
                .filter((one) => one.isOutside)
                .map((one) => this.instance(one))
                .sort((a, b) => Boolean(b.args) - Boolean(a.args));
        if (!type.args) this.outsides.set(type.node, outside);
        return outside;
    }

    /** The member of the one type argument that has it, for a value that can be of that type. */
    memberOfArgs({ args, isPassedOn, canBeElement }, name) {
        const typeOf = (arg) => {
            const held = this.instance(arg);
            return held?.param === undefined ? held : this.instance(held.bound);
        };
        // `User.active.search("a")` in Rails
        const isScope = ({ path }) => Boolean(this.index.file(path).language.mixins);
        const ofClass = (type) =>
            this.memberOfClass(type, name) ??
            (isScope(type.node) && this.memberOfClass({ ...type, isInstance: false }, name));
        const memberOf = (type) =>
            type?.node && isClass(type.node)
                ? ofClass(type)
                : type?.members || type?.node?.kind === "file"
                  ? this.member(type, name)
                  : null;
        const found =
            isPassedOn || canBeElement ? args.map((arg) => this.each(typeOf(arg), memberOf)).filter(Boolean) : [];
        return found.length === 1 ? guessed(found[0], true) : null;
    }

    /**
     * The member of a class or its parents, or undefined when there is none. A definition wins over a stored value,
     * also one of a parent: `self.debug = True` can call the setter of a parent.
     */
    memberOfClass(type, name, file) {
        const { isDefined, isStored } = this.index.namesOfMembers(name),
            isSeen = file?.language.seesMember && ((node) => file.language.seesMember(file.path, node));
        const definition = isDefined || isStored ? this.definitionOf(type, name, isSeen) : null;
        if (
            definition &&
            (definition.node?.kind !== "field" || !this.facts(definition.node).file.language.refinesFields)
        )
            return definition;
        const stored = !isStored
            ? undefined
            : this.inherited(type, (owner) => {
                  if (owner.node === definition?.owner.node) return null;
                  const [field] = owner.isForUsers ? [] : this.termsOf(owner.node, "fields", name),
                      value =
                          field && this.substitute(this.evaluate(field.file, field.term), { owner, receiver: type });
                  // Another name for a method is on the same side of the class as the method.
                  return value?.node &&
                      !value.isInstance &&
                      FUNCTION_KINDS.has(value.node.kind) &&
                      !this.isOnSide(value.node, type)
                      ? undefined
                      : asField(reshaped(value, { isConst: type.isConst }));
              });
        if (definition) {
            if (type.skipsOwn && this.subtypes && this.index.file(type.node.path)?.language.usesMro) {
                const viaMro = this.mroMember(type, name, definition.owner?.node);
                if (viaMro) return this.anyOf([definition, viaMro]);
            }
            return stored?.node || stored?.anyOf ? { ...definition, holds: stored } : definition;
        }
        // A class can hold another name of a class: `Shop::Error`.
        if (stored !== undefined)
            return this.each(stored, (value) =>
                value?.node && isClass(value.node) && !type.isInstance
                    ? value
                    : this.adding(value, {
                          isStored:
                              type.isInstance ||
                              (!this.index.isModule(type.node) &&
                                  (value?.valueNode || HOLDER_KINDS.has(value?.node?.kind)))
                                  ? "field"
                                  : true,
                      }),
            );
        if (type.skipsOwn && this.subtypes && this.index.file(type.node.path)?.language.usesMro) {
            const viaMro = this.mroMember(type, name, null);
            if (viaMro) return viaMro;
        }
        const ofUsers = type.isSelf ? this.memberOfUsers(type, name) : null;
        if (ofUsers) return ofUsers;
        const target = this.aliased(type);
        return target === undefined
            ? undefined
            : this.unlessInside(`${type.node.id}.${name}`, () =>
                  this.member(target, name, file ?? this.index.file(type.node.path)),
              );
    }

    /**
     * Looks for something, but not again inside that search: `type Tree = Leaf | Tree[]` contains itself, and so does
     * `companion object : Dice()`.
     */
    unlessInside(step, find) {
        if (this.expanding.has(step)) return undefined;
        this.expanding.add(step);
        try {
            return find();
        } finally {
            this.expanding.delete(step);
        }
    }

    /** The member that a class or one of its parents defines. */
    definitionOf(type, name, isFit = () => true) {
        const found = this.inherited(type, (owner) => {
            const node = this.membersOf(owner, name).find(isFit),
                facts = this.facts(owner.node);
            if (node) return this.with({ node, owner, receiver: type }, this.typesOfReceiver(node, type));
            return facts?.companion === undefined
                ? undefined
                : this.unlessInside(`${owner.node.id}.${name}`, () =>
                      this.memberOfClass(this.evaluate(facts.file, facts.companion), name),
                  );
        });
        const isMethod = FUNCTION_KINDS.has(found?.node?.kind) && this.index.file(found.node.path).language.hidesByKind;
        const property = isMethod ? this.definitionOf(type, name, ({ kind }) => HOLDER_KINDS.has(kind)) : null;
        return property ? { ...property, called: () => found } : found;
    }

    /** A mixin can call the members of the classes that use it, and a parent those of its subclasses. */
    memberOfUsers({ node, isInstance }, name, depth = 0) {
        const users =
            this.index.file(node.path).language.mixins && depth < MAX_NESTING
                ? [...(this.subtypes?.children.get(node.id) ?? [])]
                : [];
        const memberOf = (type) => this.memberOfClass(type, name) ?? this.memberOfUsers(type, name, depth + 1);
        return users.length <= MAX_USERS ? this.anyOf(users.map((user) => memberOf({ node: user, isInstance }))) : null;
    }

    /** The first result of `find` for a class and then its parents, or undefined. */
    inherited(type, find, seen = new Set()) {
        if (seen.has(type.node)) return undefined;
        seen.add(type.node);
        const { node, isInstance, skipsOwn } = type,
            { mixins } = this.index.file(node.path)?.language ?? {};
        const through = (parents, isInstance, seen) => {
            for (const parent of parents) {
                // In Go, another name for a type can have methods of its own: `type Pos int`.
                for (
                    let base = reshaped(this.substitute(parent, { owner: type }), type);
                    base?.node && isClass(base.node) && !seen.has(base.node);
                    base = this.aliased(base)
                ) {
                    const value =
                        !isInstance && base.node.kind === mixins
                            ? (find({ ...base, isForUsers: true }) ??
                              through(this.related(base.node, "userMetatypes"), true, new Set()))
                            : this.inherited({ ...base, isInstance, skipsOwn: false }, find, seen);
                    if (value !== undefined) return value;
                }
            }
            return undefined;
        };
        let found = isInstance && !skipsOwn ? through(this.related(node, "wrappers"), true, seen) : undefined;
        if (found === undefined && !skipsOwn) found = find(type);
        if (found === undefined && !isInstance) found = through(this.related(node, "metatypes"), true, new Set());
        return found === undefined ? through(this.parents(node), isInstance, seen) : found;
    }

    parents(node) {
        const own = this.related(node, "parents"),
            implemented = this.index.implemented(node);
        return implemented.length ? [...own, ...implemented.flatMap((value) => value?.anyOf ?? [value])] : own;
    }

    /** The types with a role for a class. See `Declare.parent`. */
    related(node, role) {
        const all = () => this.termsOf(node, role).map(({ file, term }) => this.held(this.evaluate(file, term)));
        return this.once(this.relatives.get(role), node, () => all().flatMap((value) => value?.anyOf ?? [value]));
    }

    /**
     * The members with a name, by their type. That is the one that they name themselves, or else the one in their id.
     */
    withHome(name) {
        if (!this.homes.has(name)) {
            const homes = new Map();
            for (const node of this.index.ending(name)) {
                const { home, takesReceiver } = this.facts(node) ?? {};
                if (home != null) for (const target of this.homesOf(node)) pushMap(homes, target, node);
                // `Each.First(users)` and `users.First()` call the same method in C#.
                if (home == null ? !this.index.isAddition(node) : takesReceiver)
                    pushMap(homes, this.index.container(node), node);
            }
            this.homes.set(name, homes);
        }
        return this.homes.get(name);
    }

    /** Of the methods of a generic function, the one for the class of a value or for its nearest parent. */
    methodFor(methods, type) {
        const isFor = (home, of) => (of.name ? home?.isOutside && home.name === of.name : home?.node === of.node);
        const forClass = (of) => methods.find(({ file, of: term }) => isFor(this.evaluate(file, term), of));
        const found = type?.name
            ? forClass(type)
            : type?.node && isClass(type.node)
              ? this.inherited(type, forClass)
              : null;
        return found ? { node: found.node } : null;
    }

    /**
     * The methods of a generic function that a call can run: those for the class of its first argument, or any when
     * that is unknown.
     */
    reached(methods, given) {
        const value = given && this.held(this.evaluate(given.file, given.args[0])),
            nodes = [];
        for (const type of value?.anyOf ?? [value]) {
            const found = this.methodFor(methods, type),
                isBelow = ({ file, of }) =>
                    this.lineage(this.evaluate(file, of)).some(({ node }) => node === type.node);
            if (!found) return methods.map(({ node }) => node);
            nodes.push(
                found.node,
                ...(type.node && !type.isExact ? methods.filter(isBelow).map(({ node }) => node) : []),
            );
        }
        return [...new Set(nodes)];
    }

    /** All classes/traits a method written outside its type belongs to (including multi-bound blanket impls). */
    homesOf(method) {
        const type = this.homeType(method);
        if (type?.param !== undefined && type.bound?.anyOf) {
            return type.bound.anyOf
                .map((b) => b?.node)
                .filter(
                    (node) =>
                        node &&
                        !(
                            node.kind === "interface" &&
                            !this.facts(method).takesReceiver &&
                            this.index.node(`${node.id}.${method.name}`)
                        ),
                );
        }
        const one = this.home(method);
        return one ? [one] : [];
    }

    /** The class of a method that is written outside its class. */
    home(method) {
        const type = this.homeType(method),
            node = (type?.param === undefined ? type : type.bound)?.node ?? null;
        // A second `area` of the trait `Shape` is that of `impl Shape for Box<dyn Shape>`, so of the box and not of
        // each shape.
        const isOfHolder =
            node?.kind === "interface" &&
            !type.isSelf &&
            !this.facts(method).takesReceiver &&
            this.index.node(`${node.id}.${method.name}`);
        return isOfHolder ? null : node;
    }

    homeType(method) {
        const facts = this.facts(method);
        const type = facts?.home == null ? null : this.evaluate(facts.file, facts.home);
        return facts?.file.language.isModuleTree ? this.unaliased(type) : type;
    }

    /** The type arguments that a method gets from the value it is called on, as in `Each<T>(this List<T> all)`. */
    typesOfReceiver(method, receiver) {
        const type = this.homeType(method),
            names = type && this.facts(method).typeParams;
        const find = (name, of, actual) =>
            of?.param === name
                ? actual
                : of?.args?.length === actual?.args?.length
                  ? of?.args?.map((arg, i) => find(name, arg, actual.args[i])).find(Boolean)
                  : null;
        if (names) return names.map((name) => find(name, type, receiver) ?? null);
        if (!type?.isOutside || !type.args?.length || !receiver?.args?.length) return undefined;
        const indices = [];
        const collect = (of) => {
            if (typeof of?.param === "number") indices.push(of.param);
            else if (of?.args) for (const arg of of.args) collect(arg);
        };
        collect(type);
        if (!indices.length) return undefined;
        return Array.from({ length: Math.max(...indices) + 1 }, (_, i) => find(i, type, receiver) ?? null);
    }

    /** The definitions and declarations with the name of a function, in the same class or namespace. */
    sameNamed(node) {
        const owner = this.facts(node)?.home != null ? this.home(node) : this.index.container(node);
        return (owner ? this.withHome(node.name).get(owner) : this.index.inSameSpace(node)) ?? [];
    }

    /** The definitions of a member, such as its overloads. Those with a body come before mere declarations. */
    ownMembers(owner, name) {
        const known = this.members.get(owner) ?? new Map();
        if (!known.size) this.members.set(owner, known);
        if (!known.has(name)) {
            const rank = (node) =>
                this.facts(node)?.replaces === "interface" ? 2 : Number(FUNCTION_KINDS.has(node.kind));
            const isConstructor = name === owner.name && this.index.file(owner.path)?.language.hasNamedConstructors;
            const found = this.defined(
                isConstructor
                    ? []
                    : [...new Set([...(this.withHome(name).get(owner) ?? []), ...this.index.nested(owner, name)])],
            );
            known.set(
                name,
                found.sort((a, b) => rank(a) - rank(b)),
            );
        }
        return known.get(name);
    }

    /** Of definitions and mere declarations of one name, those that say what it does. */
    defined(nodes) {
        const bodies = nodes.filter((node) => !node.declaration);
        if (!bodies.length || !nodes.some((node) => this.index.file(node.path)?.language.headers))
            return bodies.length ? bodies : nodes;
        // `struct Window::Impl { … }` for each platform.
        if (bodies.every(isClass) && new Set(bodies.map(({ path }) => path)).size > 1) return [];
        return [...bodies, ...nodes.filter((node) => node.declaration && !this.choice.declares(node, bodies))];
    }

    /** The members that a class has itself, or those that its instances have, where a language tells them apart. */
    membersOf(type, name, isAny) {
        const { args } = type,
            all = this.ownMembers(type.node, name).filter(
                (member) => this.isOnSide(member, type) && (isAny || this.facts(member)?.replaces !== "interface only"),
            );
        return args && all.length > 1 ? this.choice.fittingConditions(all, args) : all;
    }

    /** The types that an extension asks for as the type arguments of its type: `extension Box where Value == Item`. */
    conditions(node) {
        const type = node && this.index.whole(node),
            { file, fields, typeParams } = (type !== node && this.facts(node)) || {};
        return (
            typeParams &&
            file.language.extension &&
            this.facts(type).typeParams?.map((name) => this.evaluate(file, own(fields, name))?.bound ?? null)
        );
    }

    /** Whether a member belongs to an instance, or to the class itself. Not every language keeps them apart. */
    isOnSide(member, { isInstance, isForUsers }) {
        const { isStatic, isAnySide } = this.facts(member) ?? {};
        if (isForUsers) return isStatic === "users";
        return (
            !this.index.file(member.path)?.language.isStatic ||
            isClass(member) ||
            isAnySide ||
            Boolean(isStatic) === !isInstance
        );
    }

    isStatic(member) {
        return Boolean(this.facts(member)?.isStatic);
    }

    /**
     * What a call or another use of a function or a member means: all definitions of it, or the overloads for `count`
     * arguments.
     */
    overloads(value, count) {
        const { node, receiver } = value,
            all = this.definitions(value),
            facts = this.facts(node);
        if (facts?.generic) return [node, ...this.reached(this.index.methods(facts.file, facts.generic), value.given)];
        const sameKind = (one) =>
            FUNCTION_KINDS.has(one.kind) === FUNCTION_KINDS.has(node.kind) &&
            (!this.index.file(node.path)?.language.typeNames || isClass(one) === isClass(node));
        if (!this.index.file(node.path)?.language.argumentsOf) return receiver ? all.filter(sameKind) : [node];
        // In Java a field and a method can have the same name.
        if (count === undefined) return receiver ? all.filter(sameKind) : (value.overloads ?? [node]);
        // `user.save(on: db)` can mean the `save(on:)` of a base class from a library, although `User` has a `save()`.
        const canBeOutside =
            value.given?.labels && receiver && FUNCTION_KINDS.has(node.kind) && this.outsideParents(value.owner).length;
        const { hasExactArity, hasExactTypes } = this.index.file(node.path).language;
        const isRefused = () =>
            canBeOutside ||
            hasExactArity ||
            (hasExactTypes && value.given && this.accepting({ ...value, given: null }, count));
        // In C, a name can be a function on one platform and a macro for another function on the next.
        return (
            this.accepting(value, count)?.concat(value.overloads?.filter((one) => HOLDER_KINDS.has(one.kind)) ?? []) ??
            (isRefused() ? [] : all)
        );
    }

    definitions({ node, owner, receiver, overloads }) {
        if (overloads) return overloads;
        const facts = this.facts(node),
            isByName = facts?.file.language.replacesByName; // A page without a script has no facts.
        if (receiver && owner)
            return this.membersOf(owner, node.name).filter(
                (one) => !isByName || this.facts(one).replaces === facts.replaces,
            );
        return isByName ? [node] : [...new Set(this.index.parts(node).flatMap((part) => this.index.variants(part)))];
    }

    /** The overloads that take `count` arguments, of the class and its parents, or else of another file. */
    accepting(value, count) {
        return (
            this.choice.fitting(this.candidates(value), value, count) ??
            this.choice.fitting(value.others ?? [], value, count)
        );
    }

    /** The definitions of a function, also those of the parents that no nearer class replaces. */
    candidates(value) {
        const { node, receiver, overloads } = value;
        if (overloads || !receiver) return this.definitions(value);
        const key = [receiver.node.id, value.owner.node.id, receiver.isInstance, receiver.skipsOwn, node.id].join();
        if (!this.known.has(key)) {
            const all = [...this.definitions(value)];
            const isNew = (one) =>
                !all.includes(one) &&
                !this.choice.withParametersOf(
                    one,
                    all.filter(({ kind }) => FUNCTION_KINDS.has(kind)),
                ).length;
            this.inherited(receiver, (type) => {
                all.push(...this.membersOf(type, node.name).filter(isNew));
            });
            this.known.set(key, all);
        }
        return this.known.get(key);
    }

    /** Whether a call with `count` arguments, or a use without a call, can't mean this function or property. */
    refuses(value, count) {
        const { node, isInstance, owner } = value;
        // `Slug()` never means `this.Slug()` for a function that takes `this`.
        if (node && owner && this.choice.receiverCount(node, owner)) return true;
        if (count == null || !node) return false;
        if (isInstance)
            return (
                count !== NO_CALL && Boolean(this.index.file(node.path).language.callMember) && !this.callMember(value)
            );
        if (count === NO_CALL) return FUNCTION_KINDS.has(node.kind);
        const instead = value.called?.(value, count),
            use = { ...value, typeCount: null }; // Type arguments come later.
        if (instead) return Boolean(instead.isOutside);
        if (HOLDER_KINDS.has(node.kind))
            return (
                Boolean(this.index.file(node.path).language.callMember) &&
                !this.isCallable(value) &&
                !this.accepting(use, count)
            );
        return FUNCTION_KINDS.has(node.kind) && !this.accepting(use, count);
    }

    item(value, file, part) {
        const res = this.itemRaw(value, file, part);
        return clearMatchingValueNode(res, ownValueNodeOf(value));
    }

    itemRaw(value, file, part) {
        const type = this.unaliased(this.held(value)),
            of = singled(type?.node && !type.args?.length ? (this.outsideParents(type)[0] ?? type) : type);
        const typeLang = (type?.isInstance && type.node && this.index.file(type.node.path)?.language) || {};
        const { indexer, iterators } = typeLang,
            [start, next] = (part && iterators) || [indexer];
        const own = start && this.memberOfClass(type, start),
            given = own && this.result(own),
            step = next && given?.isInstance && given.node && this.memberOfClass(given, next);
        if (own) return step ? this.result(step) : !next ? given : given?.isOutside ? this.item(given) : null;
        if (part && type?.isInstance && type.node && typeLang.isModuleTree) {
            const rustItem = this.rustIterItem(type, file);
            if (rustItem) return rustItem;
        }
        if (of?.tuple) return this.anyOf(of.tuple.map((one) => this.instance(one)));
        if (part && of?.args?.length > 1)
            return part === "pair" ? { isOutside: true, args: of.args } : this.instance(of.args[0]);
        // What a `const std::shared_ptr<User>` points to can be changed, unlike the elements of a `const
        // std::vector<User>`.
        if (of?.args?.length)
            return reshaped(this.instance(argumentIn(of, of.args.at(-1))), {
                isConst: of.isConst && !of.name?.endsWith("_ptr"),
            });
        const { outsideMembers } = (of?.isOutside && file?.language) || {};
        return outsideMembers?.get?.(of) ?? (of?.isOutside || (of && !of.isInstance) ? of : null);
    }

    /** Element type for Rust `IntoIterator` / `Iterator` types via associated `Item`, `into_iter()`, or `next()`. */
    rustIterItem(type, file) {
        const assocItem = this.memberOfClass({ ...type, isInstance: false }, "Item");
        const resolvedAssoc = assocItem && this.unaliased(assocItem);
        if (resolvedAssoc && !resolvedAssoc.isOutside) return this.instance(resolvedAssoc);
        const into = this.memberOfClass(type, "into_iter");
        const iterVal = into ? this.result(into) : null;
        if (iterVal?.isOutside) return this.item(iterVal, file);
        if (iterVal?.isInstance && iterVal.node && iterVal.node !== type.node) {
            const innerAssoc = this.memberOfClass({ ...iterVal, isInstance: false }, "Item");
            const innerResolved = innerAssoc && this.unaliased(innerAssoc);
            if (innerResolved && !innerResolved.isOutside) return this.instance(innerResolved);
            const nextFn = this.memberOfClass(iterVal, "next");
            const nextRes = nextFn && this.result(nextFn);
            if (nextRes) return this.item(nextRes, file);
        }
        const ownNext = this.memberOfClass(type, "next");
        const ownNextRes = ownNext && this.result(ownNext);
        return ownNextRes ? this.item(ownNextRes, file) : null;
    }

    at(value, position) {
        const res = this.atRaw(value, position);
        return clearMatchingValueNode(res, ownValueNodeOf(value));
    }

    atRaw(value, position) {
        const of = this.unaliased(this.held(value));
        if (of?.tuple) return this.instance(of.tuple[position]);
        if (of?.members) return this.instance(this.member(of, String(position)));
        if (typeof position === "string") return this.item(value); // The key of a map whose values have one type.
        if (of?.args?.length === 1 && of.isOutside)
            return (of.isPassedOn && this.component(of.args[0], position)) ?? this.instance(of.args[0]);
        return this.component(of, position) ?? (of?.isOutside ? of : null);
    }

    /** What `val (id, name) = user` takes from a class, a pair or a tuple, or undefined. */
    component(value, position) {
        const of = this.unaliased(this.held(value)),
            facts = of?.node && isClass(of.node) ? this.facts(of.node) : null;
        if (facts?.params) return this.substitute(this.evaluate(facts.file, facts.params[position]), { owner: of });
        return of?.tuple || of?.args?.length === 2 ? this.instance((of.tuple ?? of.args)[position]) : undefined;
    }

    /** Evaluates one parameter (or callback inner parameter) from a single signature. */
    paramFromSignature({ file, params, names, labels, self, rest, ...context }, value, position, inner) {
        const at =
            value.given?.labels && position >= 0
                ? this.choice.places({ file, params, labels }, value.given)?.[position]
                : position;
        const term = at === undefined ? null : parameterAt(at, params, names, self, rest);
        if (term == null) return null;
        const rawType = this.substitute(this.evaluate(file, term), context);
        const type =
            rest !== undefined &&
            typeof at === "number" &&
            at >= rest &&
            rawType?.isOutside &&
            rawType.args?.length === 1
                ? this.instance(rawType.args[0])
                : rawType;
        return inner === null ? this.instance(type) : this.parameter(this.instance(type), inner, null);
    }

    /** Overload signature entries for a TypeScript/JS function with multiple declaration overloads. */
    overloadSignaturesOf(value) {
        if (!isFunction(value)) return [];
        const facts = this.facts(value.node);
        if (!facts?.overloadSignatures?.length) return [];
        return facts.overloadSignatures
            .map((term) => this.evaluate(facts.file, term))
            .filter((sig) => sig?.signature)
            .map((sig) => ({
                ...sig.signature,
                file: facts.file,
                owner: value.owner,
                receiver: value.receiver,
                called: value,
            }));
    }

    /** Parameter `position` of a function, or parameter `inner` of the function that is passed there. */
    parameter(value, position, inner) {
        if (!value) return null;
        if (value.from && (value.isResult || !value.called)) return this.taken(value, position, inner);
        value = this.meant(this.inferred(value.called?.(value) || value));
        if (value.node?.kind === "interface" && !value.isInstance && inner !== null)
            return this.parameter(this.instance(value), inner, null); // `Handler { it.run() }`
        const signatures = isFunction(value)
            ? this.definitions(value).flatMap((node) => [
                  ...this.overloadSignaturesOf({ ...value, node }),
                  ...this.signaturesOf({ ...value, node }),
              ])
            : this.signaturesOf(value);
        if (!signatures.length) signatures.push(...this.signaturesOf(this.onlyMethod(value)));
        let fallback = null;
        for (const sig of signatures) {
            const found = this.paramFromSignature(sig, value, position, inner);
            if (found && !found.isOutside) return found;
            fallback ??= found;
        }
        if (fallback) return fallback;
        if (!value.isOutside || position === "this" || inner === "this") return null;
        // In `Entity<Order>(it => …)`, that can also be something for orders.
        const taken = this.taken({ from: value }, position, inner);
        return taken?.node && inner !== null
            ? { ...taken, before: passedOn({ isOutside: true, args: value.args }) }
            : taken;
    }

    /**
     * What a member of an outside type asks for, or what the function that it gets does. The elements of a map are
     * pairs.
     */
    taken({ from, takes }, position, inner) {
        const { args } = from;
        if (!args) return from;
        if (takes) return this.instance(argumentIn(from, takes[inner ?? position])) ?? null;
        if (args.length > 1)
            return inner === 0 ? { isOutside: true, args } : (this.instance(args[inner ?? position]) ?? null);
        return guessed(this.instance(argumentIn(from, args[0])), inner > 0) ?? OUTSIDE;
    }

    /** The ways to call a value: `{ file, params, result, owner, receiver }`. */
    signaturesOf(value, depth = 0) {
        const type = isFunction(value) ? value : this.unaliased(this.held(value));
        if (isFunction(type)) {
            const facts = this.facts(type.node),
                declared =
                    facts?.signature === undefined
                        ? []
                        : this.signaturesOf(this.evaluate(facts.file, facts.signature), depth + 1);
            if (declared.length) return declared;
            const start = this.choice.receiverCount(type.node, type.owner),
                params = facts?.params?.slice(start) ?? [],
                names = facts?.names?.slice(start);
            return facts
                ? [
                      {
                          file: facts.file,
                          params,
                          names,
                          labels: facts.labels,
                          result: facts.type,
                          rest: facts.arity?.[1] === null ? Math.max(0, facts.arity[2] - start) : undefined,
                          owner: type.owner,
                          receiver: type.receiver,
                          called: type,
                      },
                  ]
                : [];
        }
        if (type?.signature)
            return [
                {
                    ...type.signature,
                    file: type.file,
                    owner: type.owner,
                    receiver: type.receiver,
                    called: type.passedTo,
                },
            ];
        if (type?.param !== undefined) return depth < MAX_NESTING ? this.signaturesOf(type.bound, depth + 1) : [];
        const inside = type?.anyOf ?? type?.tuple ?? (type?.isOutside ? type.args : null);
        if (inside) return depth < MAX_NESTING ? inside.flatMap((part) => this.signaturesOf(part, depth + 1)) : [];
        const facts = type?.node && isClass(type.node) ? this.facts(type.node) : null;
        if (facts?.params && !type.isInstance && depth === 0)
            return [{ file: facts.file, params: facts.params, names: facts.names, owner: type }];
        return (facts?.signatures ?? []).map((term) => ({
            ...this.evaluate(facts.file, term)?.signature,
            file: facts.file,
            owner: type,
        }));
    }

    /** Python C3 linearization for `super().method()` cooperative multiple inheritance. */
    c3Mro(node, seen = new Set()) {
        if (this.mros.has(node)) return this.mros.get(node);
        if (seen.has(node)) return [node];
        seen.add(node);
        const direct = this.parents(node)
            .map((p) => p?.node)
            .filter((p) => p && isClass(p) && p !== node);
        const seqs = [...direct.map((p) => [...this.c3Mro(p, seen)]), [...direct]];
        const out = [node];
        while (seqs.some((s) => s.length)) {
            const head = seqs.find((s) => s.length && seqs.every((other) => other.indexOf(s[0]) <= 0))?.[0];
            if (!head) break;
            out.push(head);
            for (const s of seqs) if (s[0] === head) s.shift();
        }
        seen.delete(node);
        this.mros.set(node, out);
        return out;
    }

    /** Cooperative MRO lookup for `super().name()` across subclasses of a mixin or base class. */
    mroMember(type, name, stopAt) {
        const subs = [...(this.subtypes?.children.get(type.node.id) ?? [])];
        if (!subs.length || subs.length > MAX_USERS) return null;
        const hits = [];
        for (const sub of subs) {
            const mro = this.c3Mro(sub),
                idx = mro.indexOf(type.node);
            if (idx < 0) continue;
            for (let i = idx + 1; i < mro.length; i++) {
                const cand = mro[i];
                if (cand === stopAt) break;
                const [member] = this.membersOf({ node: cand, isInstance: type.isInstance }, name);
                if (member) {
                    hits.push({ node: member, owner: { node: cand, isInstance: type.isInstance }, receiver: type });
                    break;
                }
            }
        }
        return hits.length ? this.anyOf(hits) : null;
    }

    /** Bounded O(E) Pass 2: bottom-up EDG-ordered usage-driven structural parameter inference against in-scope classes. */
    inferParams() {
        const inferred = new Map(),
            seedFiles = new Set(),
            scopeCache = new Map(),
            barrelPathsCache = new Map(),
            classesByFile = new Map();
        const fileMembers = [];
        for (const file of this.topoSortFiles()) {
            const byFn = collectArgMembersOfFile(file);
            if (byFn) fileMembers.push([file, byFn]);
        }
        if (!fileMembers.length) {
            this.inferredParams = inferred;
            return;
        }
        const { fieldsByName, openAliasClasses } = this.buildMemberFieldIndex();
        const memberClassCache = new Map();
        const classesWithMember = (m) => {
            let set = memberClassCache.get(m);
            if (set) return set;
            set = new Set();
            const addWithSubtypes = (cls) => {
                if (!cls || set.has(cls)) return;
                const stack = [cls];
                while (stack.length) {
                    const cur = stack.pop();
                    if (!cur || set.has(cur)) continue;
                    set.add(cur);
                    const kids = this.subtypes?.children.get(cur.id);
                    if (kids) for (const k of kids) stack.push(this.index.whole(k));
                }
            };
            for (const node of this.index.ending(m)) {
                const owner = this.index.container(node);
                if (owner && isClass(owner)) addWithSubtypes(this.index.whole(owner));
                const { home } = this.facts(node) ?? {};
                if (home != null) {
                    for (const target of this.homesOf(node)) {
                        if (target && isClass(target)) addWithSubtypes(this.index.whole(target));
                    }
                }
            }
            const fieldOwners = fieldsByName.get(m);
            if (fieldOwners) for (const owner of fieldOwners) addWithSubtypes(owner);
            memberClassCache.set(m, set);
            return set;
        };
        for (const [file, byFn] of fileMembers) {
            const candidates = this.inScopeClasses(file, scopeCache, barrelPathsCache, classesByFile);
            if (!candidates.size) continue;
            for (const [suffix, byIdx] of byFn) {
                for (const [idx, members] of byIdx) {
                    if (!isSpecificMemberSignature(members)) continue;
                    const match = this.matchStructuralClass(
                        file,
                        members,
                        candidates,
                        classesWithMember,
                        openAliasClasses,
                    );
                    if (!match) continue;
                    const key = `${file.path}#${suffix}`;
                    const arr = inferred.get(key) ?? [];
                    arr[idx] = match;
                    inferred.set(key, arr);
                    seedFiles.add(file.path);
                }
            }
        }
        this.inferredParams = inferred;
        if (inferred.size) this.resetDependentValues(seedFiles);
    }

    /** Bottom-up import topological order (callees/leaves before importers) so Pass-2 refinements cascade cleanly. */
    topoSortFiles() {
        const files = [...this.index.files.values()];
        if (files.length < 2) return files;
        const state = new Map(); // 1 = visiting, 2 = done
        const ordered = [];
        for (const start of files) {
            if (state.get(start.path) === 2) continue;
            const stack = [[start, null]];
            while (stack.length) {
                const top = stack[stack.length - 1];
                const [file, deps] = top;
                if (deps === null) {
                    if (state.get(file.path)) {
                        stack.pop();
                        continue;
                    }
                    state.set(file.path, 1);
                    const next = [];
                    for (const imp of file.imports.values()) {
                        const target = this.index.target(file, imp.specifier);
                        if (target && target !== file && !state.get(target.path)) next.push(target);
                    }
                    top[1] = next;
                } else if (deps.length) {
                    const dep = deps.pop();
                    if (!state.get(dep.path)) stack.push([dep, null]);
                } else {
                    state.set(file.path, 2);
                    ordered.push(file);
                    stack.pop();
                }
            }
        }
        return ordered;
    }

    /** Pre-indexes stored fields and object-type alias keys per class, plus open/non-object alias classes. */
    buildMemberFieldIndex() {
        const fieldsByName = new Map(),
            openAliasClasses = new Set();
        const addField = (name, cls) => {
            let set = fieldsByName.get(name);
            if (!set) fieldsByName.set(name, (set = new Set()));
            set.add(cls);
        };
        for (const file of this.index.files.values()) {
            for (const [suffix, def] of Object.entries(file.defs)) {
                if (!suffix) continue;
                const raw = this.index.node(`${file.path}#${suffix}`);
                if (!raw || !isClass(raw)) continue;
                const whole = this.index.whole(raw);
                if (def.fields) for (const fname of Object.keys(def.fields)) addField(fname, whole);
                if (def.companion != null || def.wrappers?.length) openAliasClasses.add(whole);
                if (def.alias != null) {
                    const term = file.terms[def.alias];
                    if (term?.[0] === "object" && term[1]) {
                        for (const k of Object.keys(term[1])) addField(k, whole);
                    } else {
                        openAliasClasses.add(whole);
                    }
                }
            }
        }
        const stack = [...openAliasClasses];
        while (stack.length) {
            const cur = stack.pop();
            const kids = this.subtypes?.children.get(cur.id);
            if (!kids) continue;
            for (const k of kids) {
                const whole = this.index.whole(k);
                if (openAliasClasses.has(whole)) continue;
                openAliasClasses.add(whole);
                stack.push(whole);
            }
        }
        return { fieldsByName, openAliasClasses };
    }

    addFileReverseDeps(file, reexportsByFile, addRev) {
        const linkSpec = (spec, bidirectional = false) => {
            if (!spec) return;
            const target = this.index.target(file, spec);
            if (!target) return;
            addRev(target.path, file.path);
            if (bidirectional) addRev(file.path, target.path);
        };
        for (const imp of file.imports.values()) linkSpec(imp.specifier);
        for (const re of reexportsByFile.get(file.path) ?? []) linkSpec(re.specifier);
        for (const inc of file.includes ?? []) linkSpec(inc.slice(1, -1).trim());
        for (const t of file.terms) if (t?.[0] === "module") linkSpec(t[1]);
        for (const def of Object.values(file.defs)) if (def.augments) linkSpec(def.augments[0], true);
    }

    buildReverseDepMap() {
        const revDeps = new Map();
        const addRev = (targetPath, dependentPath) => {
            if (!targetPath || !dependentPath || targetPath === dependentPath) return;
            let set = revDeps.get(targetPath);
            if (!set) revDeps.set(targetPath, (set = new Set()));
            set.add(dependentPath);
        };
        const { reexportsByFile } = this.index.resolution;
        for (const file of this.index.files.values()) this.addFileReverseDeps(file, reexportsByFile, addRev);
        return revDeps;
    }

    /** Clears memoized values ONLY for files with inferred params and their transitive importers/dependents. */
    resetDependentValues(seedFiles) {
        const revDeps = this.buildReverseDepMap();
        const dirty = new Set(seedFiles);
        const queue = [...seedFiles];
        const implicitLangs = new Set();
        for (let i = 0; i < queue.length; i++) {
            const p = queue[i];
            const f = this.index.file(p);
            if (f && (f.language.isVisible || f.language.visibleSpaces)) implicitLangs.add(f.language);
            for (const dep of revDeps.get(p) ?? []) {
                if (dirty.has(dep)) continue;
                dirty.add(dep);
                queue.push(dep);
            }
        }
        if (implicitLangs.size) {
            for (const file of this.index.files.values()) {
                if (file.values.length && implicitLangs.has(file.language)) dirty.add(file.path);
            }
        }
        for (const p of dirty) {
            const file = this.index.file(p);
            if (file && file.values.length) {
                file.values.length = 0;
                file.depths.length = 0;
            }
        }
    }

    inScopeClasses(file, cache, barrelPathsCache, classesByFile) {
        if (cache.has(file.path)) return cache.get(file.path);
        const paths = new Set([file.path]);
        const { reexportsByFile } = this.index.resolution;
        for (const imp of file.imports.values()) {
            const target = this.index.target(file, imp.specifier);
            if (!target) continue;
            paths.add(target.path);
            let hops = barrelPathsCache.get(target.path);
            if (hops === undefined) {
                const reexports = reexportsByFile.get(target.path);
                if (reexports?.length) {
                    hops = new Set();
                    for (const re of reexports) {
                        const hop = this.index.target(target, re.specifier);
                        if (hop) hops.add(hop.path);
                    }
                } else {
                    hops = null;
                }
                barrelPathsCache.set(target.path, hops);
            }
            if (hops) for (const hp of hops) paths.add(hp);
        }
        const wholes = new Set();
        for (const p of paths) {
            let fileClasses = classesByFile.get(p);
            if (fileClasses === undefined) {
                fileClasses = [];
                for (const node of this.index.nodes(p)) {
                    if (isClass(node)) fileClasses.push(this.index.whole(node));
                }
                classesByFile.set(p, fileClasses);
            }
            for (const cls of fileClasses) wholes.add(cls);
        }
        cache.set(file.path, wholes);
        return wholes;
    }

    matchStructuralClass(file, members, candidateSet, classesWithMember, openAliasClasses) {
        const entries = [...members.entries()];
        let smallest = null;
        for (const [m] of entries) {
            const set = classesWithMember(m);
            if (smallest === null || set.size < smallest.size) smallest = set;
        }
        const shortlist = [];
        if (smallest && smallest.size < candidateSet.size) {
            for (const cand of smallest) if (candidateSet.has(cand)) shortlist.push(cand);
            for (const cand of openAliasClasses)
                if (candidateSet.has(cand) && !smallest.has(cand)) shortlist.push(cand);
        } else {
            for (const cand of candidateSet)
                if (!smallest || smallest.has(cand) || openAliasClasses.has(cand)) shortlist.push(cand);
        }
        const hits = shortlist.filter((cand) =>
            entries.every(([m, isCalled]) => {
                const found = this.memberOfClass({ node: cand, isInstance: true }, m, file);
                if (!found || found.isOutside) return false;
                if (isCalled && found.node && !FUNCTION_KINDS.has(found.node.kind) && !this.isCallable(found))
                    return false;
                return true;
            }),
        );
        if (!hits.length) return null;
        if (hits.length === 1) return { node: hits[0], isInstance: true, isInferred: true, isArgInferred: true };
        const lineages = hits.map((h) => new Set(this.lineage({ node: h, isInstance: true }).map((t) => t.node)));
        const common = hits.filter((base) => lineages.every((lin) => lin.has(base)));
        return common.length === 1
            ? { node: common[0], isInstance: true, isInferred: true, isArgInferred: true }
            : null;
    }
}

function collectArgMembersOfFile(file) {
    const { terms } = file;
    let hasArg = false;
    for (let i = 0; i < terms.length; i++) {
        if (terms[i]?.[0] === "arg") {
            hasArg = true;
            break;
        }
    }
    if (!hasArg) return null;
    const byFn = new Map(),
        calledGets = new Set();
    for (let i = 0; i < terms.length; i++) {
        const t = terms[i];
        if (!t) continue;
        if (t[0] === "call" && typeof t[1] === "number") {
            let target = t[1];
            while (terms[target]?.[0] === "given" || terms[target]?.[0] === "with") target = terms[target][1];
            calledGets.add(target);
        }
    }
    for (let i = 0; i < terms.length; i++) {
        const t = terms[i];
        if (!t || t[0] !== "get" || typeof t[1] !== "number" || typeof t[2] !== "string") continue;
        const recv = terms[t[1]];
        if (!recv || recv[0] !== "arg") continue;
        const [, suffix, idx] = recv;
        let byIdx = byFn.get(suffix);
        if (!byIdx) byFn.set(suffix, (byIdx = new Map()));
        let map = byIdx.get(idx);
        if (!map) byIdx.set(idx, (map = new Map()));
        map.set(t[2], (map.get(t[2]) ?? false) || calledGets.has(i));
    }
    return byFn.size ? byFn : null;
}

function isSpecificMemberSignature(members) {
    if (members.size < 2) return false;
    return [...members.keys()].some((m) => !TRIVIAL_MEMBERS.has(m.toLowerCase()));
}
