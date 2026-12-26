/**
 * Works out what the terms of `terms.js` stand for, on the definitions of the whole repository. A value is one of
 *
 *   { node }                  a definition itself: a function, a class, a variable, or a file as a module.
 *                             A member also has `owner`, the class it was found on, and `receiver`, the value it was read from.
 *   { node, isInstance }      a value whose type is that class
 *   { isOutside }             something from outside the repository, with its `name` where that is known
 *   { space, file }           a namespace, as `file` sees it
 *   { param, bound }          a type parameter
 *   { signature, file }       a function type or a function without a definition of its own
 *   { tuple }, { members }    values inside values
 *   { anyOf }                 one of several values
 *   { node, called }          a module, and a function for what a call of the same name means
 *
 * Classes and outside types can carry `args`, their type arguments. `null` means unknown: a caller may still guess by name,
 * but not for something from outside the repository.
 */
export const OUTSIDE = Object.freeze({ isOutside: true });
const ACTIVE = Symbol("active");
const TOO_DEEP = Symbol("too deep");
const MAX_DEPTH = 200;
export const CLASS_KINDS = new Set(["class", "struct", "interface", "trait", "enum", "type", "object", "module"]);
const FUNCTION_KINDS = new Set(["function", "method"]);
const MAX_ALIAS_STEPS = 8;
/** How far to look inside types such as `Promise<Result<User>[]>`. A type can also contain itself. */
const MAX_NESTING = 4;

const isClass = (node) => CLASS_KINDS.has(node.kind);
const own = (object, key) => (object && Object.hasOwn(object, key) ? object[key] : undefined);

/** What a list, a map or a promise from outside gives can be a value of one of its type arguments. */
const passedOn = (value) => (value.args ? { ...value, isPassedOn: true } : value);

export class Evaluator {
    /** `index` finds nodes by id and by name, and `modules` follows imports. See `links.js`. */
    constructor(index) {
        this.index = index;
        this.depth = 0;
        this.cycle = Infinity;
        this.expanding = new Set();
        this.members = new Map();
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
        file.values[term] = value;
        return value;
    }

    read(file, [op, a, b, c]) {
        const of = (term) => this.evaluate(file, term), each = (term, step) => this.each(of(term), step);
        switch (op) {
            case "def": return this.sharing(file, this.definition(file, a), b);
            case "name": return this.sharing(file, this.index.free(this, file, a, b, c), b);
            case "global": return this.index.global(this, file, a);
            case "self": return { ...this.definition(file, a), isInstance: !b, isSelf: true };
            case "super": return { ...this.definition(file, a), isInstance: true, skipsOwn: true };
            case "above": return each(a, (value) => value && { ...value, isInstance: true, skipsOwn: true });
            case "methods": return b === undefined ? this.anyOf(this.index.methods(file, a).map(({ node }) => ({ node }))) : each(b, (value) => this.methodFor(this.index.methods(file, a), this.held(value)));
            case "package": return this.index.package(a);
            case "param": return { param: a, bound: of(b) };
            case "literal": return a ? { isOutside: true, name: a } : OUTSIDE;
            case "get": return each(a, (value) => this.member(value, b));
            case "call": return each(a, (value) => this.result(value, b));
            case "new": return each(a, (value) => this.instance(value));
            case "item": return each(a, (value) => this.item(value));
            case "at": return this.entry(file, a, b) ?? each(a, (value) => this.at(value, b));
            case "class": return each(a, (value) => value && { ...value, isInstance: false });
            case "promise": return { isOutside: true, isPromise: true, args: [of(a)] };
            case "awaited": return each(a, (value) => (value?.isPromise ? this.instance(value.args[0]) : value));
            case "with": return this.with(of(a), b.map(of));
            case "narrowed": return this.narrowed(this.instance(of(a)), of(b));
            case "first": return b ? this.firstType(a.map(of)) : this.firstOf(a.map(of));
            case "any": return this.anyOf(a.map(of));
            case "parameter": return each(a, (value) => this.parameter(value, b, c));
            case "module": return this.index.module(this, file, a, b);
            case "function": return { signature: { params: a, result: b }, file };
            case "tuple": return { tuple: a.map(of), names: b };
            case "object": return { members: a, file };
        }
        throw new Error(`unknown term: ${op}`);
    }

    definition(file, suffix) {
        const node = this.index.node(suffix ? `${file.path}#${suffix}` : file.path);
        return node ? { node: this.index.whole(node) } : null;
    }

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

    firstOf(values) { return values.find((v) => v && !v.isOutside) ?? values.find((v) => v) ?? null; }

    anyOf(values) {
        const all = values.flatMap((value) => value?.anyOf ?? value ?? []), inside = all.filter((value) => !value.isOutside);
        return inside.length > 1 ? { anyOf: inside } : inside[0] ?? all[0] ?? null;
    }

    each(value, step) { return value?.anyOf ? this.anyOf(value.anyOf.map(step)) : step(value); }

    narrowed(value, before) { return value?.node ? { ...value, before } : before ?? value; }

    with(value, args) { return value && args ? { ...value, args } : value; }

    /** A variable of a module or a field of a class, without a definition of its own. */
    field(file, suffix, name) {
        const term = own(own(file.defs, suffix)?.fields, name);
        return term === undefined ? null : this.evaluate(file, term);
    }

    /** The same for each part of a type. */
    allFacts(node) { return this.index.parts(node).map((part) => this.facts(part)).filter(Boolean); }

    /** What is known about a definition: `{ file, type, params, parents, … }`, with the terms of its own file. */
    facts(node) {
        const file = this.index.file(node.path);
        return file ? { file, ...own(file.defs, node.id.slice(node.path.length + 1)) } : null;
    }

    hasParameter({ args }, depth = 0) {
        return depth < MAX_NESTING && Boolean(args?.some((arg) => arg && (arg.param !== undefined || this.hasParameter(arg, depth + 1))));
    }

    /** A type parameter becomes the type argument of the class that the member was found on. */
    substitute(value, { owner, receiver, called } = {}) {
        if (!value) return null;
        if (value.anyOf) return this.each(value, (one) => this.substitute(one, { owner, receiver, called }));
        if (value.isSelf && receiver) return { ...receiver, isInstance: value.isInstance, skipsOwn: false };
        if (value.param !== undefined) {
            const argument = (of) => of?.args?.[typeof value.param === "number" ? value.param : this.facts(of.node)?.typeParams?.indexOf(value.param)];
            return argument(called) ?? argument(owner) ?? argument(owner?.owner) ?? value;
        }
        if (value.signature && owner && !value.owner) return { ...value, owner, receiver };
        // A class inside a generic class knows the type arguments of the outer one.
        if (value.owner && value.owner.node === owner?.node && isClass(value.node)) value = { ...value, owner };
        return this.hasParameter(value) ? { ...value, args: value.args.map((arg) => this.substitute(arg, { owner, called })) } : value;
    }

    /** What a definition holds: the value of a variable, or the result of a property. */
    held(value) {
        if (!value?.node || value.isInstance || value.node.kind === "file" || isClass(value.node)) return value;
        const facts = this.facts(value.node);
        return facts ? this.substitute(this.evaluate(facts.file, facts.type), value) : null;
    }

    /** Replaces a type by the type it is another name for. */
    unaliased(value) {
        for (let i = 0; i < MAX_ALIAS_STEPS && value?.node; i++) {
            const facts = isClass(value.node) ? this.facts(value.node) : null;
            if (facts?.alias == null) return value;
            const target = this.substitute(this.evaluate(facts.file, facts.alias), { owner: value });
            value = value.isInstance ? this.instance(target) : target;
        }
        return value;
    }

    instance(value) {
        if (value?.anyOf) return this.each(value, (one) => this.instance(one));
        const type = this.held(value);
        if (type?.anyOf) return this.instance(type);
        return type?.node && !type.isInstance ? { ...type, isInstance: true } : type;
    }

    /** The result of a call. Calling a class creates an instance. */
    result(value, count) {
        if (!value) return null;
        if (value.isOutside) return passedOn(value);
        if (value.called) return this.result(value.called(), count);
        if (value.anyOf) return this.each(value, (one) => this.result(one, count));
        if (value.param !== undefined) return this.result(value.bound, count);
        if (value.node && !value.isInstance) {
            if (value.node.kind === "file") return OUTSIDE;
            if (isClass(value.node)) return { ...this.instance(this.unaliased(value)), isExact: true };
            value = { ...value, node: this.overloads(value, count)[0] };
            if (!value.node) return null;
            if (!FUNCTION_KINDS.has(value.node.kind)) return this.result(this.held(value), count);
        }
        const [signature] = this.signaturesOf(value);
        return signature ? this.substitute(this.evaluate(signature.file, signature.result), signature) : null;
    }

    member(value, name) {
        const held = this.held(value);
        if (!held) return null;
        if (held.anyOf) return this.each(held, (one) => this.member(one, name));
        if (held.param !== undefined) return this.member(this.instance(held.bound), name);
        if (held.members) return own(held.members, name) === undefined ? null : this.evaluate(held.file, held.members[name]);
        if (held.space !== undefined) return this.index.inSpace(held.file, held.space, name);
        if (held.isOutside) {
            const extension = this.index.extension(this, held, name);
            return extension || (held.isPassedOn && this.memberOfArgs(held, name)) || (extension === null ? null : passedOn(held));
        }
        if (held.names?.includes(name)) return this.at(held, held.names.indexOf(name));
        if (held.tuple && /^\d+$/.test(name)) return this.at(held, name);
        // In Java, the component of a record is `user` inside and `user()` outside.
        if (held.signature?.params.length === 0) return this.member(this.evaluate(held.file, held.signature.result), name);
        if (!held.node) return OUTSIDE;
        if (held.node.kind === "file") return this.index.exported(this, this.index.file(held.node.path), name);
        const found = this.memberOfClass(held, name);
        if (found !== undefined) return found;
        if (held.before) return this.member(held.before, name);
        const outside = this.outsideParent(held);
        return outside ? this.member(outside, name) : this.isOpen(held) ? null : OUTSIDE;
    }

    /** Whether a value can have members that only the subclasses of its type have, or the classes that take a trait. */
    isOpen(value) {
        if (!value?.node || !isClass(value.node)) return false;
        return (value.isSelf && value.node.kind === "trait") || Boolean(this.index.file(value.node.path)?.language.isDynamic);
    }

    /** The first type from outside that a class builds on, as `List<User>` in `class Users : List<User>`. */
    outsideParent(type, seen = new Set()) {
        if (seen.has(type.node)) return null;
        seen.add(type.node);
        for (const parent of this.parents(type.node)) {
            const base = this.unaliased(this.substitute(parent, { owner: type })), outside = base?.node && isClass(base.node) ? this.outsideParent(base, seen) : base;
            if (outside?.isOutside) return outside;
        }
        return null;
    }

    /** The member of a type argument of an outside type. */
    memberOfArgs({ args }, name, depth = 0) {
        for (const arg of depth < MAX_NESTING && args ? args.toReversed() : []) {
            const type = this.instance(arg);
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
        const definition = this.inherited(type, (owner) => {
            const [node] = this.ownMembers(owner.node, name);
            return node ? this.with({ node, owner, receiver: type }, this.inferred(node, type)) : undefined;
        });
        if (definition) return definition;
        const stored = this.inherited(type, (owner) => {
            const facts = this.allFacts(owner.node).find(({ fields }) => own(fields, name) !== undefined);
            const value = facts && this.evaluate(facts.file, facts.fields[name]), isNestedType = value?.node && !value.isInstance && isClass(value.node);
            return facts && this.substitute(isNestedType ? { ...value, owner } : value, { owner, receiver: type });
        });
        if (stored !== undefined) return stored;
        const target = this.unaliased(type);
        const step = `${type.node.id}.${name}`;
        if (target?.node === type.node || this.expanding.has(step)) return undefined;
        this.expanding.add(step); // `type Tree = Leaf | Tree[]` contains itself.
        try { return this.member(target, name); }
        finally { this.expanding.delete(step); }
    }

    /** The first result of `find` for a class and then its parents, or undefined. */
    inherited(type, find, seen = new Set()) {
        if (seen.has(type.node)) return undefined;
        seen.add(type.node);
        const found = type.skipsOwn ? undefined : find(type);
        if (found !== undefined) return found;
        for (const parent of this.parents(type.node)) {
            const base = this.unaliased(this.substitute(parent, { owner: type }));
            const value = base?.node && isClass(base.node) ? this.inherited({ ...base, skipsOwn: false }, find, seen) : undefined;
            if (value !== undefined) return value;
        }
        return undefined;
    }

    parents(node) {
        const own = this.allFacts(node).flatMap(({ file, parents = [] }) => parents.map((term) => this.evaluate(file, term)));
        return [...own, ...this.index.implemented(node)].flatMap((value) => value?.anyOf ?? [value]);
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

    homeType(method) {
        const facts = this.facts(method);
        return facts?.home == null ? null : this.evaluate(facts.file, facts.home);
    }

    /** The type arguments that a method gets from the value it is called on, as in `Each<T>(this List<T> all)`. */
    inferred(method, receiver) {
        const type = this.homeType(method), names = type && this.facts(method).typeParams;
        const find = (name, of, actual) => (of?.param === name ? actual : of?.args?.map((arg, i) => find(name, arg, actual?.args?.[i])).find(Boolean));
        return names?.map((name) => find(name, type, receiver) ?? null);
    }

    /** The definitions of a member, such as its overloads. Those with a body come before mere declarations. */
    ownMembers(owner, name) {
        const known = this.members.get(owner) ?? new Map();
        if (!known.size) this.members.set(owner, known);
        if (!known.has(name)) {
            const inside = this.index.parts(owner).flatMap((part) => {
                const members = this.facts(part)?.members;
                return members ? (own(members, name) ?? []).map((suffix) => this.index.node(`${part.path}#${suffix}`)) : this.index.variants(this.index.node(`${part.id}.${name}`));
            });
            const isConstructor = name === owner.name && this.index.file(owner.path)?.language.hasNamedConstructors;
            const all = isConstructor ? [] : [...new Set([...inside, ...this.index.named(name).filter((node) => this.home(node) === owner)])];
            const withBody = all.filter((node) => !node.declaration), found = withBody.length ? withBody : all;
            known.set(name, found.sort((a, b) => FUNCTION_KINDS.has(a.kind) - FUNCTION_KINDS.has(b.kind)));
        }
        return known.get(name);
    }

    /** What a call or another use of a function or a member means: all definitions of it, or the overloads for `count` arguments. */
    overloads({ node, owner, receiver }, count) {
        const all = receiver ? this.ownMembers(owner.node, node.name) : this.index.variants(node), facts = this.facts(node);
        if (facts?.generic) return [node, ...this.index.methods(facts.file, facts.generic).map((method) => method.node)];
        if (!this.index.file(node.path)?.language.argumentsOf) return receiver ? all : [node];
        // In Java a field and a method can have the same name.
        if (count === undefined) return receiver ? all.filter((one) => FUNCTION_KINDS.has(one.kind) === FUNCTION_KINDS.has(node.kind)) : [node];
        const fitting = (nodes) => { const fit = nodes.filter((one) => FUNCTION_KINDS.has(one.kind) && this.accepts(one, count + this.receiverCount(one, owner))); return fit.length ? fit : undefined; };
        return fitting(all) ?? (receiver && this.inherited(receiver, (type) => fitting(this.ownMembers(type.node, node.name)))) ?? (this.index.file(node.path).language.hasExactArity ? [] : all);
    }

    /** 1 when the value that a method is called on fills its first parameter, as with `this User user` in C#. */
    receiverCount(node, owner) { return this.facts(node)?.takesReceiver && (!owner || this.home(node) === owner.node) ? 1 : 0; }

    accepts(node, count) {
        const facts = this.facts(node), [min, max] = facts?.arity ?? [facts?.params?.length ?? 0, facts?.params?.length ?? 0];
        return count >= min && (max === null || count <= max);
    }

    item(value) {
        const type = this.unaliased(this.held(value)), of = type?.node && !type.args?.length ? this.outsideParent(type) ?? type : type;
        if (of?.tuple) return this.anyOf(of.tuple.map((one) => this.instance(one)));
        if (of?.args?.length) return this.instance(of.args.at(-1));
        return of?.isOutside || (of && !of.isInstance) ? of : null;
    }

    /** The key or the value when a loop goes over a map: `for (const [key, value] of users)`. */
    entry(file, term, position) {
        const [op, of] = file.terms[term], map = op === "item" ? this.unaliased(this.held(this.evaluate(file, of))) : null;
        return map?.isOutside && map.args?.length === 2 ? this.instance(map.args[position]) : null;
    }

    at(value, position) {
        const of = this.unaliased(this.held(value));
        if (of?.tuple) return this.instance(of.tuple[position]);
        if (of?.args?.length === 1 && of.isOutside) return this.instance(of.args[0]);
        return of?.isOutside ? of : null;
    }

    /** Parameter `position` of a function, or parameter `inner` of the function that is passed there. */
    parameter(value, position, inner) {
        if (!value) return null;
        if (value.isPassedOn) return value;
        for (const { file, params, ...context } of this.signaturesOf(value)) {
            if (params.length <= position && params.length !== 1) continue;
            const type = this.substitute(this.evaluate(file, params[Math.min(position, params.length - 1)]), context);
            const found = inner === null ? this.instance(type) : this.parameter(type, inner, null);
            if (found) return found;
        }
        return value.isOutside ? passedOn(value) : null;
    }

    /** The ways to call a value: `{ file, params, result, owner, receiver }`. */
    signaturesOf(value, depth = 0) {
        const isFunction = (of) => of?.node && !of.isInstance && FUNCTION_KINDS.has(of.node.kind);
        const type = isFunction(value) ? value : this.unaliased(this.held(value));
        if (isFunction(type)) {
            const facts = this.facts(type.node), declared = facts?.signature === undefined ? [] : this.signaturesOf(this.evaluate(facts.file, facts.signature), depth + 1);
            if (declared.length) return declared;
            const params = facts?.params?.slice(this.receiverCount(type.node, type.owner)) ?? [];
            return facts ? [{ file: facts.file, params, result: facts.type, owner: type.owner, receiver: type.receiver, called: type }] : [];
        }
        if (type?.signature) return [{ ...type.signature, file: type.file, owner: type.owner, receiver: type.receiver }];
        if (type?.param !== undefined) return depth < MAX_NESTING ? this.signaturesOf(type.bound, depth + 1) : [];
        const inside = type?.anyOf ?? type?.tuple ?? (type?.isOutside ? type.args : null);
        if (inside) return depth < MAX_NESTING ? inside.flatMap((part) => this.signaturesOf(part, depth + 1)) : [];
        const facts = type?.node && isClass(type.node) ? this.facts(type.node) : null;
        return (facts?.signatures ?? []).map((term) => ({ ...this.evaluate(facts.file, term)?.signature, file: facts.file, owner: type }));
    }
}
