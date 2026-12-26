/**
 * Works out what the terms of `terms.js` stand for, on the definitions of the whole repository. A value is one of
 *
 *   { node }                  a definition itself: a function, a class, a variable, or a file as a module.
 *                             With `overloads`, the function is one of several that the name can mean. A member also
 *                             has `owner`, the class it was found on, and `receiver`, the value it was read from.
 *   { node, isInstance }      a value whose type is that class
 *   { isOutside }             something from outside the repository, with its `name` where that is known
 *   { space, file }           a namespace, as `file` sees it, with a `node` where it has a definition
 *   { param, bound }          a type parameter, or a value of it with `isInstance`
 *   { signature, file }       a function type or a function without a definition of its own, with the `owner` or the function (`passedTo`)
 *                             whose type arguments it uses
 *   { tuple }, { members }    values inside values
 *   { anyOf }                 one of several values
 *   { node, called }          a definition, and a function for what a call of the same name means if that is something else
 *
 * Classes and outside types can carry `args`, their type arguments, and what is called can carry `given`, the arguments of the
 * call. A member of an outside value has `from`, that value, and `isResult` when it is known what a call of the member gives.
 * One that can be any of several functions with the same result has that as `result`.
 *
 * Where a language tells them apart, a value has `pointers`, the number of pointers to it, and `isConst` when it can't be changed.
 *
 * `null` means unknown: a caller may still guess by name, but not for something from outside the repository.
 */
import { pushMap } from "../../util/paths.js";
import { NO_CALL } from "./terms.js";

export const OUTSIDE = Object.freeze({ isOutside: true });
const ACTIVE = Symbol("active");
const TOO_DEEP = Symbol("too deep");
const MAX_DEPTH = 200;
export const CLASS_KINDS = new Set(["class", "struct", "interface", "trait", "enum", "type", "object", "module"]);
const FUNCTION_KINDS = new Set(["function", "method"]);
export const HOLDER_KINDS = new Set(["field", "variable", "constant"]);
const MAX_ALIAS_STEPS = 8;
/** How far to look inside types such as `Promise<Result<User>[]>`. A type can also contain itself. */
const MAX_NESTING = 4;
/** What a mixin of very many classes expects from them says nothing about who is called. */
const MAX_USERS = 24;

/** The label of a closure after the parentheses of a call. It goes to the next parameter that takes a function. */
export const TRAILING = "{}";

/** What a type can have other types for. See `Declare.parent`. */
const ROLES = ["parents", "wrappers", "metatypes", "userMetatypes"];

/** How well a value fits a parameter. Even another type can fit, as something that is converted. A nearer parent fits better. */
const FIT = Object.freeze({ NONE: -1000, OTHER: 0, OTHER_OUTSIDE: 100, UNKNOWN: 200, SUBTYPE: 300, INFERRED: 390, SAME: 400 });
const nearer = (steps) => FIT.SUBTYPE + Math.max(0, 50 - steps);
/** What makes a parameter fit a bit worse: that the call has to make a list for it, or a value that can be missing. */
const IN_LIST = 1, AS_CONST = 1, AS_NULLABLE = 5;
/** Types that all others belong to. */
const ANY = new Set(["Any", "Object", "object"]);

export const isClass = (node) => CLASS_KINDS.has(node.kind);
const own = (object, key) => (object && Object.hasOwn(object, key) ? object[key] : undefined);

/** What a list, a map or a promise from outside gives can be a value of one of its type arguments. */
const passedOn = (value) => (value.args ? { ...value, isPassedOn: true } : value);

/** The same with the pointers of another value too. What a pointer points to can be changed, also when the pointer can't. */
function reshaped(value, { pointers, isConst } = {}) {
    if (!value || !(pointers || isConst)) return value;
    return { ...value, pointers: (value.pointers ?? 0) + (pointers || 0), isConst: value.isConst || (isConst && !value.pointers) };
}

/** The term of a parameter. A single one can be there for all arguments, as in `(...args)`. */
function parameterAt(position, params, names, self) {
    if (position === "this") return self;
    if (typeof position === "string") return params[names?.indexOf(position)];
    return position < params.length || params.length === 1 ? params.at(Math.min(position, params.length - 1)) : null;
}

export class Evaluator {
    /** `index` finds nodes by id and by name, and `modules` follows imports. See `links.js`. */
    constructor(index) {
        this.index = index;
        this.depth = 0;
        this.cycle = Infinity;
        this.expanding = new Set();
        this.members = new Map();
        this.declarations = new Map();
        this.wholes = new Map();
        this.homes = new Map();
        this.outsides = new Map();
        this.known = new Map();
        this.factsOf = new Map();
        this.others = new Map();
    }

    /** The value of a use, or null when it is unknown or too deep to follow. */
    valueOf(file, term) {
        try { return this.evaluate(file, term); }
        catch (error) {
            if (error !== TOO_DEEP) throw error;
            this.depth = 0;
            this.cycle = Infinity;
            return null;
        }
    }

    /**
     * Each term is worked out once. A term that depends on itself is unknown, and so is every term on that circle.
     * Otherwise the answer would depend on which of them was asked for first.
     */
    evaluate(file, term) {
        if (term == null) return null;
        const known = file.values[term];
        if (known === ACTIVE) {
            this.cycle = Math.min(this.cycle, file.depths[term]);
            return null;
        }
        if (known !== undefined) return known;
        if (this.depth >= MAX_DEPTH) throw TOO_DEEP;
        file.values[term] = ACTIVE;
        file.depths[term] = this.depth++;
        const around = this.cycle; // A circle that an earlier part of the same term is on says nothing about this part.
        this.cycle = Infinity;
        let value;
        try { value = this.read(file, file.terms[term]) ?? null; }
        catch (error) {
            file.values[term] = undefined;
            throw error;
        }
        this.depth--;
        if (this.cycle <= this.depth) {
            value = null;
            if (this.cycle === this.depth) this.cycle = Infinity;
        }
        this.cycle = Math.min(this.cycle, around);
        file.values[term] = value;
        return value;
    }

    read(file, [op, a, b, c]) {
        const of = (term) => this.evaluate(file, term), each = (term, step) => this.each(of(term), step);
        switch (op) {
            case "def": return this.sized(file, this.sharing(file, this.definition(file, a), b));
            case "name": return this.sized(file, this.sharing(file, this.index.free(this, file, a, b, c), b));
            case "global": return this.sized(file, this.index.global(this, file, a));
            case "self": return { ...this.definition(file, a), isInstance: !b, isSelf: true };
            case "super": return { ...this.definition(file, a), isInstance: !b, skipsOwn: true };
            case "above": return each(a, (value) => value && { ...value, isInstance: true, skipsOwn: true });
            case "methods": return b === undefined ? this.anyOf(this.index.methods(file, a).map(({ node }) => ({ node }))) : each(b, (value) => this.methodFor(this.index.methods(file, a), this.held(value)));
            case "package": return this.index.package(a);
            case "param": return { param: a, bound: of(b) };
            case "literal": return a ? { isOutside: true, name: a, ...(b ? { isConstant: true } : {}) } : OUTSIDE;
            case "get": return each(a, (value) => this.sized(file, this.memberFor(file, value, b)));
            case "call": return each(a, (value) => this.result(value, b));
            case "given": {
                const [inner, all, count, isType] = file.terms[a], give = (value) => this.adding(value, { given: { file, args: b, labels: c } });
                return inner === "first" && !isType ? this.firstOf(all.map((term) => each(term, give)), count) : each(a, give);
            }
            case "mapped": return each(a, (value) => (value?.isOutside ? { isOutside: true, name: "Array", args: [of(b)] } : value));
            case "new": return each(a, (value) => (b ? this.exactly(value) : this.instance(value)));
            case "item": return each(a, (value) => this.item(value, file));
            case "at": return this.entry(file, a, b) ?? each(a, (value) => this.at(value, b));
            case "class": return each(a, (value) => { const type = this.unaliased(this.held(value)); return type && { ...type, isInstance: false }; });
            case "promise": return { isOutside: true, isPromise: true, args: [of(a)] };
            case "awaited": return each(a, (value) => (value?.isPromise ? this.instance(value.args[0]) : value));
            case "nullable": return each(a, (value) => value && { ...value, isNullable: true });
            case "itself": return each(a, (value) => (value?.node && !value.isInstance ? { ...value, isItself: true } : value));
            case "shaped": return each(a, (value) => this.shaped(value, b, Boolean(c)));
            case "with": return this.with(this.sized(file, of(a), b.length), b.map(of));
            case "narrowed": return this.narrowed(this.instance(of(a)), of(b));
            case "first": return c ? this.firstType(a.map(of)) : this.firstOf(a.map(of), b);
            case "otherwise": return this.otherwise(of(a), () => of(b));
            case "constant": { const type = of(b)?.node; return type?.kind === "enum" && this.termsOf(type, "fields", c).length ? { node: type } : of(a); }
            case "any": return this.anyOf(a.map(of));
            case "parameter": return each(a, (value) => this.parameter(value, b, c));
            case "module": return this.index.module(this, file, a, b);
            case "function": return { signature: { params: a, result: b, ...c }, file };
            case "tuple": return { tuple: a.map(of), names: b };
            case "object": return { members: a, file };
        }
        throw new Error(`unknown term: ${op}`);
    }

    definition(file, suffix) {
        const node = this.index.node(suffix ? `${file.path}#${suffix}` : file.path);
        return node ? { node: this.index.whole(node) } : null;
    }

    /** The type or function with this many type parameters, where a name alone can mean several: `Result` and `Result<T>`. */
    sized(file, value, size) {
        if (!file.language.countsTypes || value?.isInstance) return value;
        if (!value?.node || !isClass(value.node)) return size ? this.adding(value, { typeCount: size }) : value;
        const fits = (node) => this.sizeOf(node) === (size ?? 0), node = fits(value.node) ? null : this.index.closest(file, this.index.alike(value.node).filter(fits));
        return node ? { ...value, node: this.index.whole(node) } : value;
    }

    sizeOf(node) { return this.facts(node)?.typeParams?.length ?? 0; }

    /** Of a type and a value with the same name, the one that is meant: `const Shape: Shape`. */
    sharing(file, value, isType) {
        if (!file.language.typeNames || !value?.node) return value;
        const fits = ({ kind }) => (isType ? CLASS_KINDS.has(kind) : kind !== "interface" && kind !== "type");
        if (fits(value.node)) return value;
        const node = this.index.variants(value.node).find(fits);
        return node ? { node } : value;
    }

    /** The same for a name in the place of a type, which is no member with the name of its type: `Tag Tag { get; }`. */
    firstType(values) {
        const types = values.filter((value) => value && !value.isInstance && (!value.node || isClass(value.node)));
        return types.find((type) => !type.isOutside) ?? types.at(-1) ?? null;
    }

    firstOf(values, count) {
        const fitting = values.filter((value) => value && !this.refuses(value, count));
        return fitting.find((v) => !v.isOutside) ?? fitting.find((v) => v.name || v.from?.args?.some((arg) => arg && !arg.isOutside)) ?? fitting.find((v) => v.args) ?? fitting[0] ?? values.find((v) => v) ?? null;
    }

    otherwise(value, instead) { return value && (!value.isOutside || value.isDeclared) ? value : instead() ?? value; }

    anyOf(values) {
        const all = values.flatMap((value) => value?.anyOf ?? value ?? []), isSame = (a, b) => a === b || (a.isInstance && b.isInstance && a.node === b.node && !a.args && !b.args);
        const inside = all.filter((value, i) => !value.isOutside && !all.some((other, j) => j < i && isSame(other, value)));
        return inside.length > 1 ? { anyOf: inside } : inside[0] ?? all[0] ?? null;
    }

    each(value, step) { return value?.anyOf ? this.anyOf(value.anyOf.map(step)) : step(value); }

    narrowed(value, before) { return value?.node ? { ...value, before } : before ?? value; }

    with(value, args) { return args ? this.adding(value, { args }) : value; }

    /** A value with what a call adds to it. What is called can be something else than the value itself. */
    adding(value, more) { return value && { ...value, ...more, ...(value.called ? { called: (use, count) => this.each(value.called(use, count), (one) => this.adding(one, more)) } : {}) }; }

    /** A variable of a module or a field of a class, without a definition of its own. */
    field(file, suffix, name) {
        const term = own(own(file.defs, suffix)?.fields, name);
        return term === undefined ? null : this.evaluate(file, term);
    }

    /** The terms that the parts of a type give for a role, such as its parents, or for one of its fields. */
    termsOf(node, key, name) {
        if (!this.wholes.has(node)) {
            const terms = new Map(), add = (id, file, term) => pushMap(terms, id, { file, term });
            for (const { file, fields = {}, ...facts } of this.index.parts(node).map((part) => this.facts(part)).filter(Boolean)) {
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
            this.factsOf.set(node, facts = file ? { file, ...own(file.defs, node.id.slice(node.path.length + 1)) } : null);
        }
        return facts;
    }

    hasParameter({ args }, depth = 0) {
        return depth < MAX_NESTING && Boolean(args?.some((arg) => arg && (arg.param !== undefined || arg.signature || this.hasParameter(arg, depth + 1))));
    }

    /** A type parameter becomes the type argument of the class that the member was found on. */
    substitute(value, { owner, receiver, called } = {}) {
        if (!value) return null;
        if (value.anyOf) return this.each(value, (one) => this.substitute(one, { owner, receiver, called }));
        if (value.isSelf && receiver && value.node === owner?.node) return { ...receiver, isInstance: value.isInstance, skipsOwn: false, pointers: value.pointers };
        if (value.param !== undefined) {
            const argument = (of) => of?.args?.[typeof value.param === "number" ? value.param : this.facts(of.node)?.typeParams?.indexOf(value.param)];
            const found = argument(called) ?? argument(owner) ?? argument(owner?.owner);
            return found ? reshaped(value.isInstance ? this.instance(found) : found, value) : value;
        }
        if (value.signature && (owner || called) && !value.owner && !value.passedTo) return { ...value, owner, receiver, passedTo: called };
        // A class inside a generic class knows the type arguments of the outer one.
        if (value.node && value.owner && value.owner.node === owner?.node && isClass(value.node)) value = { ...value, owner };
        return this.hasParameter(value) ? { ...value, args: value.args.map((arg) => this.substitute(arg, { owner, called })) } : value;
    }

    /** What a definition holds: the value of a variable, or the result of a property. */
    held(value, depth = 0) {
        if (!value?.node || value.isInstance || value.node.kind === "file" || isClass(value.node)) return value;
        const facts = depth < MAX_ALIAS_STEPS ? this.facts(value.node) : null;
        const held = facts ? reshaped(this.substitute(this.evaluate(facts.file, facts.type), value), { isConst: value.receiver?.isConst }) : null;
        return FUNCTION_KINDS.has(held?.node?.kind) ? held : this.held(held, depth + 1); // A variable can hold the value of another one.
    }

    /** Replaces a type by the type it is another name for. */
    unaliased(value) {
        for (let i = 0; i < MAX_ALIAS_STEPS && value?.node; i++) {
            const facts = isClass(value.node) ? this.facts(value.node) : null;
            if (facts?.alias == null) return value;
            const target = this.substitute(this.evaluate(facts.file, facts.alias), { owner: value });
            value = reshaped(value.isInstance ? this.instance(target) : target, value);
        }
        return value;
    }

    /** A value with so many more pointers to it. Without a pointer, `*users` can be anything. */
    shaped(value, pointers, isConst) {
        const held = this.held(value);
        if (held?.node && !isClass(held.node)) return value;
        return pointers < 0 && (held?.node || held?.args) && !(this.unaliased(held)?.pointers > 0) ? null : reshaped(held, { pointers, isConst });
    }

    instance(value) {
        if (value?.anyOf) return this.each(value, (one) => this.instance(one));
        const type = this.held(value);
        if (type?.anyOf) return this.instance(type);
        if (type?.isOutside && type.isInstance === false) return { ...type, isInstance: undefined };
        return (type?.node || type?.param !== undefined) && !type.isInstance && !type.isItself ? { ...type, isInstance: true } : type;
    }

    exactly(value) {
        const instance = this.instance(value);
        return instance?.isInstance || instance?.isOutside ? { ...instance, isExact: true } : instance;
    }

    /** The result of a call. Calling a class creates an instance. */
    result(value, count) {
        const instead = value?.called?.(value, count);
        if (instead) return this.result(instead, count);
        if (!value || value.isResult) return value?.byArgument && value.given ? value.byArgument(this.held(this.evaluate(value.given.file, value.given.args[0]))) : value;
        if (value.isOutside) return value.result ?? passedOn(value);
        if (value.anyOf) return this.each(value, (one) => this.result(one, count));
        if (value.param !== undefined) return this.result(value.bound, count);
        if (value.isAccessor) return this.instance(this.held(value));
        if (value.node && !value.isInstance) {
            if (value.node.kind === "file") return OUTSIDE;
            if (isClass(value.node)) return { ...this.instance(this.inferred(this.unaliased({ ...value, isItself: false }))), isExact: true };
            const [node] = this.overloads(value, count);
            if (!node) return this.index.file(value.node.path).language.hasExactArity ? null : OUTSIDE;
            value = this.inferred({ ...value, node });
            if (!FUNCTION_KINDS.has(value.node.kind)) return this.result(this.held(value), count);
        }
        const [signature] = this.signaturesOf(value), given = signature && this.substitute(this.evaluate(signature.file, signature.result), signature);
        return !signature ? this.result(this.callMember(value), count) : given?.isOutside ? { ...given, isDeclared: true } : given;
    }

    /** The member that runs when an instance is called, or null. */
    callMember(value) {
        const type = this.unaliased(this.held(value)), name = type?.isInstance && type.node && this.index.file(type.node.path)?.language.callMember;
        return (name && this.memberOfClass(type, name)) || null;
    }

    /** The method that a function stands for when it is passed as this interface, or null. */
    onlyMethod(value) {
        const type = this.unaliased(this.held(value)), node = type?.isInstance && type.node ? this.index.onlyMethod(type.node) : null;
        return node && { node, owner: type, receiver: type };
    }

    /** Whether what a variable or property holds can be called. */
    isCallable(value) { return this.signaturesOf(this.held(value)).length > 0 || Boolean(this.callMember(value)); }

    /** A generic function or class with the type arguments that a call asks for: `twice { User() }` for `fun <T> twice(block: () -> T)`. */
    inferred(value) {
        const { given } = value ?? {}, names = given && value.node && !value.args?.every(Boolean) ? this.facts(value.node)?.typeParams : null;
        const [signature] = names ? this.signaturesOf(this.meant(value)) : [], places = signature && this.places(signature, given);
        if (!places) return value;
        const pairs = places.map((place, i) => [this.evaluate(signature.file, signature.params[place]), this.evaluate(given.file, given.args[i])]);
        const args = names.map((name, i) => value.args?.[i] ?? this.firstOf(pairs.map(([asked, one]) => this.matching(name, asked, one))));
        return args.some(Boolean) ? { ...value, args } : value;
    }

    /** What a type parameter stands for when `value` is passed where the type `asked` is asked for. */
    matching(param, asked, value, depth = 0) {
        if (!asked || !value || depth > MAX_NESTING) return null;
        if (asked.param !== undefined) return asked.param === param ? reshaped(this.instance({ ...value, isItself: false }), { pointers: -asked.pointers }) : null;
        if (asked.signature) return this.matching(param, this.evaluate(asked.file, asked.signature.result), this.result(value), depth + 1);
        if (!this.hasParameter(asked)) return null;
        const type = this.lineage(value).find((one) => one.args && (asked.node ? one.node === asked.node : one.isOutside));
        return type ? this.firstOf(asked.args.map((arg, i) => this.matching(param, arg, type.args[i], depth + 1))) : null;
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
        const found = type?.node && this.inherited(type, (owner) => {
            const [node] = this.fitting(this.withHome(owner.node.name).get(owner.node) ?? [], { owner, given }, given.labels.length) ?? [];
            return node && { node, owner };
        });
        const facts = type?.node ? this.facts(type.node) : null;
        return found || (facts?.initializer === undefined ? type : { ...this.evaluate(facts.file, facts.initializer), owner: type });
    }

    /** The types of a value, from its own to those of its distant parents. */
    lineage(value) {
        const types = [], queue = [value], seen = new Set();
        for (const one of queue) {
            const held = this.held(one), type = this.unaliased(held);
            if (held?.node && seen.has(held.node)) continue; // `type Tree = Leaf | Tree[]` contains itself.
            seen.add(held?.node);
            if (type?.anyOf) queue.push(...type.anyOf);
            else if (type?.param !== undefined) queue.push(type.bound);
            else if (type && !types.some((known) => (type.node ? known.node === type.node : known.name === type.name))) {
                types.push(type);
                if (type.node) queue.push(...this.parents(type.node).map((parent) => this.substitute(parent, { owner: type })));
                else if (type.isPassedOn) queue.push(...type.args.toReversed().map((arg) => (arg?.isOutside ? passedOn(arg) : arg)));
            }
        }
        return types;
    }

    /** The member as code in `file` sees it, which can know it by another name or import it from elsewhere. */
    memberFor(file, value, name) {
        const { accessors, hasExtensions } = file.language, found = this.member(value, name, file);
        if (accessors && value && (!found || found.isOutside || this.isForeign(file, found))) {
            for (const other of accessors(name)) {
                const accessor = this.member(value, other, file);
                if (accessor?.owner && this.isForeign(file, accessor)) return { ...accessor, isAccessor: true };
            }
        }
        if (!hasExtensions || !value) return found;
        // A member comes before what is added to the type, unless it does not fit the call.
        const added = () => this.index.added(this, file, value, name), one = found && !found.isOutside ? found : added();
        return one?.node ? { ...one, called: (use, count) => (this.fitsNot(one, use, count, found) ? one === found ? added() : found : null) } : one ?? found;
    }

    /** Whether a member can't be what the call `use` with `count` arguments means. What adds to a type that `has` such a member must surely fit. */
    fitsNot(member, { given }, count, has) {
        const use = { ...member, given: given && { ...given, isSure: has?.isResult } };
        return HOLDER_KINDS.has(member.node.kind) ? !this.isCallable(member) && !this.accepting(use, count) : this.refuses(use, count);
    }

    /** The type that a function adds a member to. */
    extendedType(node) {
        const facts = this.facts(node);
        return this.unaliased(this.evaluate(facts.file, facts.extends));
    }

    /** How far the type that a function extends is from the first of these types, which `lineage` returns. */
    distance(types, node) {
        const { outsideTypes } = this.index.file(node.path).language, asked = this.extendedType(node);
        const type = asked?.param === undefined ? asked : asked.bound ?? { isOutside: true, name: "Any" };
        const isSame = (one) => (type.node ? one.node === type.node : one.isOutside && (one.name === type.name || own(outsideTypes, one.name)?.includes(type.name)));
        const at = type?.node || type?.isOutside ? types.findIndex(isSame) : -1;
        return at >= 0 ? at : type?.name === "Any" ? types.length : Infinity;
    }

    /** One of these functions as a member of `value`. Type parameters can stand for a part of that: `fun <T> List<T>.second(): T`. */
    extending(value, node, others) {
        const { typeParams } = this.facts(node);
        return { node, others, ...(typeParams ? { args: typeParams.map((param) => this.matching(param, this.extendedType(node), value)) } : {}) };
    }

    isForeign(file, { owner }) { return Boolean(owner) && this.index.file(owner.node.path).language !== file.language; }

    member(value, name, file) {
        const held = this.held(value);
        if (!held) return null;
        if (held.anyOf) return this.each(held, (one) => this.member(one, name, file));
        if (held.param !== undefined) return this.member(held.isInstance ? this.instance(held.bound) : held.bound, name, file);
        if (held.members) return own(held.members, name) === undefined ? null : this.evaluate(held.file, held.members[name]);
        if (held.space !== undefined) return this.index.fromSpace(this, held, name);
        if (held.isOutside) return this.memberOutside(held, name, file);
        if (held.names?.includes(name)) return this.at(held, held.names.indexOf(name));
        if (held.tuple && /^\d+$/.test(name)) return this.at(held, name);
        // In Java, the component of a record is `user` inside and `user()` outside.
        if (held.signature?.params.length === 0) return this.member(this.evaluate(held.file, held.signature.result), name, file);
        if (!held.node) return OUTSIDE;
        if (held.node.kind === "file") return this.index.exported(this, this.index.file(held.node.path), name);
        const found = this.memberOfClass(held, name);
        // A call can't mean a property such as `Count`, but the extension `Count()`.
        const added = () => this.outsideParents(held).map((type) => this.index.extension(this, type, name, file));
        if (HOLDER_KINDS.has(found?.node?.kind)) return { ...found, called: () => (this.isCallable(found) ? null : added().find((one) => one?.isAdded)) };
        if (found !== undefined) return found;
        if (held.before) return this.member(held.before, name, file);
        if (held.isNullable) return own(file?.language.outsideMembers, name)?.(held) ?? OUTSIDE;
        const outside = this.outsideParents(held), all = added(), at = all.findIndex(Boolean);
        if (at >= 0) return this.memberOutside(outside[at], name, file);
        if (all.includes(null)) return null;
        return outside.length ? this.memberOutside(outside[0], name, file) : this.isOpen(held) ? null : OUTSIDE;
    }

    memberOutside(held, name, file) {
        const extension = this.index.extension(this, held, name, file);
        if (extension?.isAdded) return { ...this.definedOutside(held, name, file), called: () => extension }; // `list.Count` is another member than `list.Count()`.
        return extension || (extension === null ? (held.isPassedOn && this.memberOfArgs(held, name)) || null : this.definedOutside(held, name, file));
    }

    definedOutside(of, name, file) {
        const held = { ...this.instance(of), called: undefined };
        const inside = held.isPassedOn && this.memberOfArgs(held, name);
        if (inside) return inside;
        const { outsideMembers, outsideTypes, hasExactTypes } = file?.language ?? {}, result = own(outsideMembers, name)?.(held);
        if (result) return { ...reshaped(result.node ? this.instance(result) : result, { isConst: held.isConst }), isResult: true, from: held };
        if (!outsideMembers || !outsideTypes) return passedOn(held);
        if (hasExactTypes) return passedOn({ isOutside: true, args: held.args, from: held.args ? held : { isOutside: true, args: [outsideMembers.get(held)] } });
        // Most members of a string give a string, but a member of a `UIView` can be anything.
        return passedOn(!own(outsideTypes, held.name) ? { ...held, name: undefined } : held.isPassedOn ? held : { ...held, from: held });
    }

    /** Whether a value can have members that only the subclasses of its type have, or the classes that take a trait. */
    isOpen(value) {
        if (!value?.node || !isClass(value.node)) return false;
        return (value.isSelf && value.node.kind === "trait") || Boolean(this.index.file(value.node.path)?.language.isDynamic);
    }

    /** The types from outside that a class builds on, as `List<User>` in `class Users : List<User>`. Those with type arguments say most. */
    outsideParents(type) {
        const outside = (type.args ? null : this.outsides.get(type.node)) ?? this.lineage(type).filter((one) => one.isOutside).map((one) => this.instance(one)).sort((a, b) => Boolean(b.args) - Boolean(a.args));
        if (!type.args) this.outsides.set(type.node, outside);
        return outside;
    }

    /** The member of a type argument of an outside type. */
    memberOfArgs({ args }, name, depth = 0) {
        for (const arg of depth < MAX_NESTING && args ? args.toReversed() : []) {
            const held = this.instance(arg), type = held?.param === undefined ? held : this.instance(held.bound);
            if (type?.tuple) return this.memberOfArgs({ args: type.tuple }, name, depth + 1);
            if (type?.anyOf) return this.each(type, (one) => this.memberOfArgs({ args: [one] }, name, depth + 1));
            const found = type?.node && isClass(type.node) ? this.memberOfClass(type, name) : type?.isOutside ? this.memberOfArgs(type, name, depth + 1) : null;
            if (found) return found;
        }
        return null;
    }

    /**
     * The member of a class or its parents, or undefined when there is none. A definition wins over a stored value, also
     * one of a parent: `self.debug = True` can call the setter of a parent.
     */
    memberOfClass(type, name) {
        const definition = this.definitionOf(type, name);
        if (definition) return definition;
        const stored = this.inherited(type, (owner) => {
            const [field] = this.termsOf(owner.node, "fields", name), value = field && this.substitute(this.evaluate(field.file, field.term), { owner, receiver: type });
            // Another name for a method is on the same side of the class as the method.
            return value?.node && !value.isInstance && FUNCTION_KINDS.has(value.node.kind) && !this.isOnSide(value.node, type) ? undefined : reshaped(value, { isConst: type.isConst });
        });
        if (stored !== undefined) return stored;
        const ofUsers = type.isSelf ? this.memberOfUsers(type, name) : null;
        if (ofUsers) return ofUsers;
        const target = this.unaliased(type);
        const step = `${type.node.id}.${name}`;
        if (target?.node === type.node || this.expanding.has(step)) return undefined;
        this.expanding.add(step); // `type Tree = Leaf | Tree[]` contains itself.
        try { return this.member(target, name, this.index.file(type.node.path)); }
        finally { this.expanding.delete(step); }
    }

    /** The member that a class or one of its parents defines. */
    definitionOf(type, name) {
        return this.inherited(type, (owner) => {
            const [node] = this.membersOf(owner, name), facts = this.facts(owner.node);
            if (node) return this.with({ node, owner, receiver: type }, this.typesOfReceiver(node, type));
            return facts?.companion === undefined ? undefined : this.memberOfClass(this.evaluate(facts.file, facts.companion), name);
        });
    }

    /** A mixin can call the members of the classes that use it. */
    memberOfUsers({ node, isInstance }, name) {
        const users = this.index.file(node.path).language.mixins === node.kind ? [...this.subtypes?.children.get(node.id) ?? []] : [];
        return users.length <= MAX_USERS ? this.anyOf(users.map((user) => this.memberOfClass({ node: user, isInstance }, name))) : null;
    }

    /** The first result of `find` for a class and then its parents, or undefined. */
    inherited(type, find, seen = new Set()) {
        if (seen.has(type.node)) return undefined;
        seen.add(type.node);
        const { node, isInstance, skipsOwn } = type, { mixins } = this.index.file(node.path)?.language ?? {};
        const through = (parents, isInstance, seen) => {
            for (const parent of parents) {
                const base = reshaped(this.unaliased(this.substitute(parent, { owner: type })), type);
                if (!base?.node || !isClass(base.node)) continue;
                const value = !isInstance && base.node.kind === mixins ? through(this.related(base.node, "userMetatypes"), true, new Set())
                    : this.inherited({ ...base, isInstance, skipsOwn: false }, find, seen);
                if (value !== undefined) return value;
            }
            return undefined;
        };
        let found = isInstance && !skipsOwn ? through(this.related(node, "wrappers"), true, seen) : undefined;
        if (found === undefined && !skipsOwn) found = find(type);
        if (found === undefined && !isInstance) found = through(this.related(node, "metatypes"), true, new Set());
        return found === undefined ? through(this.parents(node), isInstance, seen) : found;
    }

    parents(node) { return [...this.related(node, "parents"), ...this.index.implemented(node).flatMap((value) => value?.anyOf ?? [value])]; }

    /** The types with a role for a class. See `Declare.parent`. */
    related(node, role) {
        return this.termsOf(node, role).flatMap(({ file, term }) => { const value = this.evaluate(file, term); return value?.anyOf ?? [value]; });
    }

    /** The members with a name, by their type. That is the one that they name themselves, or else the one in their id. */
    withHome(name) {
        if (!this.homes.has(name)) {
            const homes = new Map();
            for (const node of this.index.ending(name)) {
                const { home, takesReceiver } = this.facts(node) ?? {};
                if (home != null) pushMap(homes, this.home(node), node);
                // `Each.First(users)` and `users.First()` call the same method in C#.
                if (home == null ? !this.index.isAddition(node) : takesReceiver) pushMap(homes, this.index.container(node), node);
            }
            this.homes.set(name, homes);
        }
        return this.homes.get(name);
    }

    /** Of the methods of a generic function, the one for the class of a value or for its nearest parent. */
    methodFor(methods, type) {
        const isFor = (home, of) => (of.isOutside ? home?.isOutside && home.name === of.name : home?.node === of.node);
        const forClass = (of) => methods.find(({ file, of: term }) => isFor(this.evaluate(file, term), of));
        const found = type?.isOutside ? type.name && forClass(type) : type?.node && isClass(type.node) ? this.inherited(type, forClass) : null;
        return found ? { node: found.node } : null;
    }

    /** The class of a method that is written outside its class. */
    home(method) {
        const type = this.homeType(method);
        return (type?.param === undefined ? type : type.bound)?.node ?? null;
    }

    /** Whether a method adds a member to the type of a value from outside. */
    takesReceiver(method, { name, args }) { return this.fit(this.homeType(method), { isOutside: true, name, args }, this.index.file(method.path).language) > FIT.UNKNOWN; }

    homeType(method) {
        const facts = this.facts(method);
        return facts?.home == null ? null : this.evaluate(facts.file, facts.home);
    }

    /** The type arguments that a method gets from the value it is called on, as in `Each<T>(this List<T> all)`. */
    typesOfReceiver(method, receiver) {
        const type = this.homeType(method), names = type && this.facts(method).typeParams;
        const find = (name, of, actual) => (of?.param === name ? actual : of?.args?.length === actual?.args?.length ? of?.args?.map((arg, i) => find(name, arg, actual.args[i])).find(Boolean) : null);
        return names?.map((name) => find(name, type, receiver) ?? null);
    }

    /** The definitions of a member, such as its overloads. Those with a body come before mere declarations. */
    ownMembers(owner, name) {
        const known = this.members.get(owner) ?? new Map();
        if (!known.size) this.members.set(owner, known);
        if (!known.has(name)) {
            const isConstructor = name === owner.name && this.index.file(owner.path)?.language.hasNamedConstructors;
            const found = this.defined(isConstructor ? [] : [...new Set([...this.withHome(name).get(owner) ?? [], ...this.index.nested(owner, name)])]);
            known.set(name, found.sort((a, b) => FUNCTION_KINDS.has(a.kind) - FUNCTION_KINDS.has(b.kind)));
        }
        return known.get(name);
    }

    /** Of definitions and mere declarations of one name, those that say what it does. */
    defined(nodes) {
        const bodies = nodes.filter((node) => !node.declaration);
        if (!bodies.length || !nodes.some((node) => this.index.file(node.path)?.language.headers)) return bodies.length ? bodies : nodes;
        return [...bodies, ...nodes.filter((node) => node.declaration && !this.declares(node, bodies))];
    }

    /** Whether a declaration is for one of the definitions. Its default arguments then count for the definition too. */
    declares(declaration, bodies) {
        const same = this.withParametersOf(declaration, bodies);
        for (const node of same) this.declarations.set(node, declaration);
        return same.length > 0;
    }

    /** The functions with the same parameters as `node`. Types from outside can have several names, so they only matter for a choice. */
    withParametersOf(node, functions) {
        const { file, params = [], labels, isConst } = this.facts(node) ?? {}, { choosesByTypes, countsTypes } = this.index.file(node.path)?.language ?? {};
        const fits = (facts) => (facts?.params?.length ?? 0) === params.length && String(facts?.labels) === String(labels) && facts?.isConst === isConst;
        const all = functions.filter((one) => fits(this.facts(one)) && (!countsTypes || this.sizeOf(one) === this.sizeOf(node)));
        if (!choosesByTypes) return all;
        const isSame = (one, other) => { const fit = this.fit(one, other, file.language); return [FIT.SAME, FIT.UNKNOWN, FIT.INFERRED].includes(fit) || (fit === FIT.OTHER_OUTSIDE && all.length === 1); };
        return all.filter((one) => {
            const other = this.facts(one), pairs = params.map((param, i) => [this.evaluate(other.file, other.params[i]), this.evaluate(file, param)]);
            return pairs.every(([a, b]) => isSame(a, b) && isSame(b, a));
        });
    }
    /** The members that a class has itself, or those that its instances have, where a language tells them apart. */
    membersOf({ node, isInstance }, name, isAny) {
        return this.ownMembers(node, name).filter((member) => this.isOnSide(member, { isInstance }) && (isAny || this.facts(member)?.replaces !== "interface only"));
    }

    /** Whether a member belongs to an instance, or to the class itself. Not every language keeps them apart. */
    isOnSide(member, { isInstance }) {
        return !this.index.file(member.path)?.language.isStatic || isClass(member) || this.isStatic(member) === !isInstance;
    }

    isStatic(member) { return Boolean(this.facts(member)?.isStatic); }

    /** What a call or another use of a function or a member means: all definitions of it, or the overloads for `count` arguments. */
    overloads(value, count) {
        const { node, receiver } = value, all = this.definitions(value), facts = this.facts(node);
        if (facts?.generic) return [node, ...this.index.methods(facts.file, facts.generic).map((method) => method.node)];
        if (!this.index.file(node.path)?.language.argumentsOf) return receiver ? all : [node];
        // In Java a field and a method can have the same name.
        if (count === undefined) return receiver ? all.filter((one) => FUNCTION_KINDS.has(one.kind) === FUNCTION_KINDS.has(node.kind)) : [node];
        // `user.save(on: db)` can mean the `save(on:)` of a base class from a library, although `User` has a `save()`.
        const canBeOutside = value.given?.labels && receiver && FUNCTION_KINDS.has(node.kind) && this.outsideParents(value.owner).length;
        const { hasExactArity, hasExactTypes } = this.index.file(node.path).language;
        const isRefused = () => canBeOutside || hasExactArity || (hasExactTypes && value.given && this.accepting({ ...value, given: null }, count));
        return this.accepting(value, count) ?? (isRefused() ? [] : all);
    }

    definitions({ node, owner, receiver, overloads }) { return overloads ?? (receiver ? this.membersOf(owner, node.name) : [...new Set(this.index.parts(node).flatMap((part) => this.index.variants(part)))]); }

    /** The overloads that take `count` arguments, of the class and its parents, or else of another file. */
    accepting(value, count) {
        return this.fitting(this.candidates(value), value, count) ?? this.fitting(value.others ?? [], value, count);
    }

    /** The definitions of a function, also those of the parents that no nearer class replaces. */
    candidates(value) {
        const { node, receiver, overloads } = value;
        if (overloads || !receiver) return this.definitions(value);
        const key = [receiver.node.id, value.owner.node.id, receiver.isInstance, receiver.skipsOwn, node.name].join();
        if (!this.known.has(key)) {
            const all = [...this.definitions(value)];
            this.inherited(receiver, (type) => { all.push(...this.membersOf(type, node.name).filter((one) => !all.includes(one) && !this.withParametersOf(one, all).length)); });
            this.known.set(key, all);
        }
        return this.known.get(key);
    }

    /** The functions that a call can mean, or undefined: those that fit the types of its arguments best, and of these the ones with the fewest parameters. */
    fitting(nodes, { owner, given, typeCount }, count) {
        const fit = nodes.filter((node) => FUNCTION_KINDS.has(node.kind) && this.accepts(node, count + this.receiverCount(node, owner), given) && this.acceptsTypes(node, typeCount));
        if (!fit.length) return undefined;
        const { choosesByTypes, hasExactTypes, isConst } = this.index.file(fit[0].path).language;
        if (!choosesByTypes || (hasExactTypes ? !given : fit.length < 2)) return fit;
        const fits = fit.map((node) => (given ? this.fitOf(node, owner, given) : 0) + (isConst ? this.fitOfReceiver(node, owner) : 0));
        const most = Math.max(...fits), best = fit.filter((_node, i) => fits[i] === most);
        if (hasExactTypes && most < (given.isSure ? FIT.SUBTYPE * count : 0)) return undefined;
        if (hasExactTypes && most <= FIT.UNKNOWN * count) return best;
        // In a library for several platforms, only one of them can have the overload with fewer parameters.
        const size = (node) => this.facts(node).params?.length ?? 0;
        return best.filter((node) => !best.some((other) => size(other) < size(node) && (other.path === node.path || !hasExactTypes)));
    }

    /** Whether a call names all type parameters of a function, or none and its arguments tell them. */
    acceptsTypes(node, count) {
        const { file, typeParams = [], params = [] } = this.facts(node);
        if (!file.language.countsTypes || count === null) return true;
        return count === undefined ? typeParams.every((name) => params.some((param) => this.mentions(this.evaluate(file, param), name))) : typeParams.length === count;
    }

    mentions(type, name, depth = 0) {
        if (!type || depth > MAX_NESTING) return false;
        const { file, signature } = type, inside = signature ? [...signature.params, signature.result].map((term) => this.evaluate(file, term)) : type.args ?? type.tuple ?? [];
        return type.param === name || inside.some((one) => this.mentions(one, name, depth + 1));
    }

    /** Whether a call with `count` arguments, or a use without a call, can't mean this function or property. */
    refuses(value, count) {
        const { node, isInstance, owner } = value;
        if (node && owner && this.receiverCount(node, owner)) return true; // `Slug()` never means `this.Slug()` for a function that takes `this`.
        if (count == null || !node) return false;
        if (isInstance) return count !== NO_CALL && Boolean(this.index.file(node.path).language.callMember) && !this.callMember(value);
        if (count === NO_CALL) return FUNCTION_KINDS.has(node.kind);
        const instead = value.called?.(value, count), use = { ...value, typeCount: null }; // Type arguments come later.
        if (instead) return Boolean(instead.isOutside);
        if (HOLDER_KINDS.has(node.kind)) return Boolean(this.index.file(node.path).language.callMember) && !this.isCallable(value) && !this.accepting(use, count);
        return FUNCTION_KINDS.has(node.kind) && !this.accepting(use, count);
    }

    /** 1 when the value that a method is called on fills its first parameter, as with `this User user` in C#. */
    receiverCount(node, owner) { return this.facts(node)?.takesReceiver && (!owner || this.home(node) === owner.node) ? 1 : 0; }

    /** A method that can change its receiver is not for one that can't be changed, and comes first for others. */
    fitOfReceiver(node, owner) {
        const { isConst } = this.facts(node);
        return Boolean(isConst) === Boolean(owner?.isConst) ? FIT.SAME : isConst ? FIT.SUBTYPE : FIT.OTHER;
    }

    /** How well the arguments of a call fit the parameters of a function. */
    fitOf(node, owner, given) {
        const { file, params = [], arity, ...facts } = this.facts(node), { language } = file, start = this.receiverCount(node, owner), own = params.slice(start), last = own.length - 1;
        // The labels can be those of another definition of the function.
        const pairs = (this.places({ ...facts, file, params: own }, given) ?? []).map((place, i) => {
            const rest = arity?.[2] ?? last, isRest = arity?.[1] === null && place >= rest && (rest === last || i < given.args.length - 1);
            return { isRest, param: this.evaluate(file, own[isRest ? rest : place]), value: this.evaluate(given.file, given.args[i]) };
        });
        if (language.hasExactTypes) return pairs.reduce((sum, { isRest, param, value }) => sum + this.exactFit(isRest ? param?.args?.[0] : param, value, language.outsideTypes), 0);
        const fit = (param, value) => this.fit(param, value, language), inferred = new Map();
        /** A type parameter stands for the type of the argument that the others fit best, or for nothing known. */
        const typeFor = ({ param: name }) => {
            const values = pairs.filter(({ param }) => param?.param === name).map(({ value }) => value), least = (type) => Math.min(...values.map((value) => fit(type, value)));
            const best = values.reduce((one, other) => (least(other) > least(one) ? other : one));
            return least(best) === FIT.UNKNOWN ? null : best;
        };
        return pairs.reduce((sum, { isRest, param, value }) => {
            const direct = fit(param, value);
            if (isRest && param?.args) return sum + Math.max(direct, fit(this.instance(param.args[0]), value) - IN_LIST);
            if (direct !== FIT.INFERRED) return sum + direct;
            if (!inferred.has(param.param)) inferred.set(param.param, typeFor(param));
            const type = inferred.get(param.param);
            return sum + (type ? fit(type, value) + FIT.INFERRED - FIT.SAME : FIT.UNKNOWN);
        }, 0);
    }

    /** The same where nothing is converted: -Infinity for a value that surely has another type. When it has a less specific one, a test can have told more. */
    exactFit(param, value, outsideTypes, depth = 0) {
        const kin = (of) => (of ? this.lineage(of) : []).flatMap((one) => one.node ?? (one.isPassedOn ? null : [one.name, ...own(outsideTypes, one.name) ?? [null]]));
        const [asked, given] = [kin(param), kin(value)];
        if (asked[0] == null || given[0] == null) return FIT.UNKNOWN;
        if (asked[0] === given[0]) {
            const isOther = depth < MAX_NESTING && param.args?.some((arg, i) => this.exactFit(arg, value.args?.[i], outsideTypes, depth + 1) === -Infinity);
            return isOther ? -Infinity : FIT.SAME;
        }
        if (asked[0] === "Any" || given.includes(asked[0])) return FIT.SUBTYPE;
        if (value.isConstant && asked.includes(given[1])) return FIT.OTHER_OUTSIDE; // Both are numbers.
        return given[0] === "Any" || asked.includes(given[0]) || (param.isOutside && asked.includes(null)) || given.includes(null) ? FIT.UNKNOWN : -Infinity;
    }

    /** A pointer is no value, and what can't be changed only goes to a copy or where nothing changes it. */
    fitsShape(type, given) {
        const isKnown = (type.node || type.name) && (given.node || given.name) && !(given.pointers < 0);
        if (isKnown && (type.pointers || 0) !== (given.pointers || 0)) return type.node ? !given.node : type.name !== given.name;
        return !isKnown || !given.isConst || type.isConst || Boolean(type.isExact);
    }

    fit(param, value, language, depth = 0) {
        const [type, given] = [param, value].map((of) => this.unaliased(this.held(of))), { outsideTypes, takesNull, infersExactly, converts } = language;
        if (!type || !given || given.isPassedOn || (given.from && !given.isResult) || (given.isOutside && !given.name)) return FIT.UNKNOWN;
        if (!this.fitsShape(type, given)) return FIT.OTHER;
        if (type.param !== undefined) {
            const bound = type.bound ? this.fit(this.instance(type.bound), given, language, depth) : FIT.SAME;
            return bound <= FIT.OTHER ? bound : infersExactly ? FIT.INFERRED : FIT.UNKNOWN;
        }
        if (Boolean(type.isNullable) !== Boolean(given.isNullable) && !takesNull?.(type)) {
            return given.isNullable ? FIT.NONE : this.fit({ ...type, isNullable: false }, given, language, depth) - AS_NULLABLE;
        }
        if (type.node && given.node) {
            const steps = type.node === given.node ? 0 : this.lineage(given).findIndex((parent) => parent.node === type.node);
            return steps ? (steps > 0 ? nearer(steps) : FIT.OTHER) : FIT.SAME - (type.isConst && !type.isExact && !given.isConst ? AS_CONST : 0);
        }
        // A lambda only fits a function type, and one with as many parameters.
        const size = given.signature?.params.length, asked = size ? this.signaturesOf(type)[0] : null;
        if (size && (asked ? asked.params.length !== size : own(outsideTypes, type.name))) return FIT.NONE;
        if (type.isOutside && given.isOutside) {
            const parents = own(outsideTypes, given.name);
            if (!type.name) return FIT.UNKNOWN;
            if (type.args && given.args && depth < MAX_NESTING) {
                const worst = Math.min(...type.args.map((arg, i) => this.fit(arg, given.args[i], language, depth + 1)));
                if (worst <= FIT.OTHER) return worst;
            }
            if (type.name === given.name) return FIT.SAME - (given.args && !type.args ? 1 : 0);
            if (ANY.has(type.name)) return parents ? FIT.UNKNOWN : FIT.OTHER_OUTSIDE;
            if (parents?.includes(type.name)) return nearer(parents.indexOf(type.name)) - (given.args && !type.args ? 1 : 0);
            return parents && own(outsideTypes, type.name) ? FIT.NONE : takesNull && !takesNull(type) ? FIT.OTHER : FIT.OTHER_OUTSIDE;
        }
        const [inside, outside] = type.node ? [type, given] : [given, type];
        // A class can convert to a `list<User>`, but it does not say what `T` is in a `list<T>`.
        const canConvert = outside.args && (inside === type || (converts && !this.hasParameter(outside)));
        if (!inside.node || !outside.name || canConvert || ANY.has(type.name)) return FIT.UNKNOWN;
        // An outside type can have an interface of the repository, and a class of the repository an outside parent.
        return inside === type ? (type.node.kind === "interface" ? FIT.UNKNOWN : FIT.OTHER) : this.outsideParents(given).length ? FIT.UNKNOWN : FIT.OTHER;
    }

    /** Whether a function takes these arguments. Its default values can be at another definition of it. */
    accepts(node, count, given) {
        const takes = (one) => this.takes(this.facts(one), count, given);
        return takes(node) || this.twins(node).some(takes);
    }

    takes(facts, count, given) {
        const size = facts?.params?.length ?? 0, [min, max] = facts?.arity ?? [size, size];
        return count >= min && (max === null || count <= max) && (!given?.labels || this.places(facts, given) !== null);
    }

    /** The other definitions of the same function: a declaration in C, or in Kotlin the `expect` of an `actual` and what a method overrides. */
    twins(node) {
        const declaration = this.declarations.get(node), known = declaration ? [declaration] : this.others.get(node);
        if (known) return known;
        const names = this.facts(node)?.names, owner = names && this.index.container(node);
        const twins = names ? this.index.parts(node).filter((one) => one !== node && String(this.facts(one)?.names) === String(names)) : [];
        if (owner) this.inherited({ node: owner, isInstance: true, skipsOwn: true }, (type) => { twins.push(...this.withParametersOf(node, this.membersOf(type, node.name))); });
        this.others.set(node, twins);
        return twins;
    }

    /** The position of the parameter that takes each argument, or null when the label of one fits nowhere. */
    places({ file, params = [], names, labels = params.map(() => "_") }, given) {
        // A function that is passed last can come after parameters that were left out.
        const placeOf = (arg, i) => (i === given.args.length - 1 && this.evaluate(given.file, arg)?.signature ? params.length - 1 : i);
        if (given.labels && names) {
            const places = given.labels.map((label, i) => (label === null ? placeOf(given.args[i], i) : names.indexOf(label)));
            return places.includes(-1) ? null : places;
        }
        if (!given.labels) return given.args.map(placeOf);
        const places = [], isRest = (i) => Boolean(labels[i]?.endsWith("..."));
        for (const label of given.labels) {
            const last = places.at(-1) ?? -1, isNext = (i) => i > last || (i === last && isRest(i));
            const at = labels.findIndex((own, i) => (label === TRAILING ? i > last && this.signaturesOf(this.evaluate(file, params[i])).length > 0
                : (i > last && own.replace("...", "") === label) || (label === "_" && i === last && isRest(i))));
            const place = at < 0 && label === TRAILING ? labels.length - 1 : at;
            if (!isNext(place)) return null;
            places.push(place);
        }
        return places;
    }

    item(value, file) {
        const type = this.unaliased(this.held(value)), of = type?.node && !type.args?.length ? this.outsideParents(type)[0] ?? type : type;
        const { indexer } = (type?.node && this.index.file(type.node.path)?.language) ?? {}, own = indexer && type.isInstance ? this.memberOfClass(type, indexer) : null;
        if (own) return this.result(own);
        if (of?.tuple) return this.anyOf(of.tuple.map((one) => this.instance(one)));
        // What a `const std::shared_ptr<User>` points to can be changed, unlike the elements of a `const std::vector<User>`.
        if (of?.args?.length) return reshaped(this.instance(of.args.at(-1)), { isConst: of.isConst && !of.name?.endsWith("_ptr") });
        const { outsideMembers } = (of?.isOutside && file?.language) || {};
        return outsideMembers?.get?.(of) ?? (of?.isOutside || (of && !of.isInstance) ? of : null);
    }

    /** The key or the value when a loop goes over a map: `for (const [key, value] of users)`. */
    entry(file, term, position) {
        const [op, of] = file.terms[term];
        if (op === "shaped") return this.entry(file, of, position);
        const map = op === "item" ? this.unaliased(this.held(this.evaluate(file, of))) : null;
        return map?.isOutside && map.args?.length === 2 ? this.instance(map.args[position]) : null;
    }

    at(value, position) {
        const of = this.unaliased(this.held(value));
        if (of?.tuple) return this.instance(of.tuple[position]);
        if (of?.members) return this.instance(this.member(of, String(position)));
        if (typeof position === "string") return this.item(value); // The key of a map whose values have one type.
        if (of?.args?.length === 1 && of.isOutside) return (of.isPassedOn && this.component(of.args[0], position)) ?? this.instance(of.args[0]);
        return this.component(of, position) ?? (of?.isOutside ? of : null);
    }

    /** What `val (id, name) = user` takes from a class, a pair or a tuple, or undefined. */
    component(value, position) {
        const of = this.unaliased(this.held(value));
        if (of?.tuple || of?.args?.length === 2) return this.instance((of.tuple ?? of.args)[position]);
        const facts = of?.node && isClass(of.node) ? this.facts(of.node) : null;
        return facts?.params ? this.substitute(this.evaluate(facts.file, facts.params[position]), { owner: of }) : undefined;
    }

    /** Parameter `position` of a function, or parameter `inner` of the function that is passed there. */
    parameter(value, position, inner) {
        if (!value) return null;
        const { from } = value, isReceiver = position === "this" || inner === "this";
        if (from && !value.called) return from.args?.length === 1 && !from.isPassedOn ? this.instance(from.args[0]) ?? OUTSIDE : passedOn(from);
        value = this.meant(this.inferred(value.called?.(value) || value));
        if (value.isPassedOn) return isReceiver ? null : value;
        const isFunction = value.node && !value.isInstance && FUNCTION_KINDS.has(value.node.kind);
        if (value.node?.kind === "interface" && !value.isInstance && inner !== null) return this.parameter(this.instance(value), inner, null); // `Handler { it.run() }`
        const signatures = isFunction ? this.definitions(value).flatMap((node) => this.signaturesOf({ ...value, node })) : this.signaturesOf(value);
        if (!signatures.length) signatures.push(...this.signaturesOf(this.onlyMethod(value)));
        for (const { file, params, names, labels, self, ...context } of signatures) {
            const at = value.given?.labels && position >= 0 ? this.places({ file, params, labels }, value.given)?.[position] : position;
            const term = at === undefined ? null : parameterAt(at, params, names, self);
            if (term == null) continue;
            const type = this.substitute(this.evaluate(file, term), context);
            const found = inner === null ? this.instance(type) : this.parameter(this.instance(type), inner, null);
            if (found) return found;
        }
        return value.isOutside && !isReceiver ? passedOn(value) : null;
    }

    /** The ways to call a value: `{ file, params, result, owner, receiver }`. */
    signaturesOf(value, depth = 0) {
        const isFunction = (of) => of?.node && !of.isInstance && FUNCTION_KINDS.has(of.node.kind);
        const type = isFunction(value) ? value : this.unaliased(this.held(value));
        if (isFunction(type)) {
            const facts = this.facts(type.node), declared = facts?.signature === undefined ? [] : this.signaturesOf(this.evaluate(facts.file, facts.signature), depth + 1);
            if (declared.length) return declared;
            const start = this.receiverCount(type.node, type.owner), params = facts?.params?.slice(start) ?? [], names = facts?.names?.slice(start);
            return facts ? [{ file: facts.file, params, names, labels: facts.labels, result: facts.type, owner: type.owner, receiver: type.receiver, called: type }] : [];
        }
        if (type?.signature) return [{ ...type.signature, file: type.file, owner: type.owner, receiver: type.receiver, called: type.passedTo }];
        if (type?.param !== undefined) return depth < MAX_NESTING ? this.signaturesOf(type.bound, depth + 1) : [];
        const inside = type?.anyOf ?? type?.tuple ?? (type?.isOutside ? type.args : null);
        if (inside) return depth < MAX_NESTING ? inside.flatMap((part) => this.signaturesOf(part, depth + 1)) : [];
        const facts = type?.node && isClass(type.node) ? this.facts(type.node) : null;
        if (facts?.params && !type.isInstance && depth === 0) return [{ file: facts.file, params: facts.params, names: facts.names, owner: type }];
        return (facts?.signatures ?? []).map((term) => ({ ...this.evaluate(facts.file, term)?.signature, file: facts.file, owner: type }));
    }
}
