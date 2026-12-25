/**
 * Works out what the terms of `terms.js` stand for, on the definitions of the whole repository. A value is one of
 *
 *   { node }                  a definition itself: a function, a class, a variable, or a file as a module.
 *                             A member also has `owner`, the class it was found on, and `receiver`, the value it was read from.
 *   { node, isInstance }      a value whose type is that class
 *   { isOutside }             something from outside the repository
 *   { param, bound }          a type parameter
 *   { signature, file }       a function type or a function without a definition of its own
 *   { tuple }, { members }    values inside values
 *
 * Classes and outside types can carry `args`, their type arguments. `null` means unknown: a caller may still guess by name,
 * but not for something from outside the repository.
 */
export const OUTSIDE = Object.freeze({ isOutside: true });
const ACTIVE = Symbol("active");
const TOO_DEEP = Symbol("too deep");
const MAX_DEPTH = 200;
export const CLASS_KINDS = new Set(["class", "struct", "interface", "trait", "enum", "type", "object"]);
const FUNCTION_KINDS = new Set(["function", "method"]);
const MAX_ALIAS_STEPS = 8;

const isClass = (node) => CLASS_KINDS.has(node.kind);
const own = (object, key) => (object && Object.hasOwn(object, key) ? object[key] : undefined);

export class Evaluator {
    /** `index` finds nodes by id and by name, and `modules` follows imports. See `links.js`. */
    constructor(index) {
        this.index = index;
        this.depth = 0;
        this.cycle = Infinity;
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
        const of = (term) => this.evaluate(file, term);
        switch (op) {
            case "def": return this.definition(file, a);
            case "name": return this.index.free(this, file, a);
            case "self": return { ...this.definition(file, a), isInstance: true, isSelf: true };
            case "super": return { ...this.definition(file, a), isInstance: true, skipsOwn: true };
            case "param": return { param: a, bound: of(b) };
            case "literal": return OUTSIDE;
            case "get": return this.member(of(a), b);
            case "call": return this.result(of(a), b);
            case "new": return this.instance(of(a));
            case "item": return this.item(of(a));
            case "at": return this.at(of(a), b);
            case "with": return this.with(of(a), b.map(of));
            case "first": return this.firstOf(a.map(of));
            case "passed": return this.passed(of(a), b, c);
            case "function": return { signature: { params: a, result: b }, file };
            case "tuple": return { tuple: a.map(of) };
            case "object": return { members: a, file };
        }
        throw new Error(`unknown term: ${op}`);
    }

    definition(file, suffix) {
        const node = this.index.node(suffix ? `${file.path}#${suffix}` : file.path);
        return node ? { node } : null;
    }

    firstOf(values) { return values.find((v) => v && !v.isOutside) ?? values.find((v) => v) ?? null; }

    with(value, args) { return value && { ...value, args }; }

    /** A variable of a module or a field of a class, without a definition of its own. */
    field(file, suffix, name) {
        const term = own(own(file.defs, suffix)?.fields, name);
        return term === undefined ? null : this.instance(this.evaluate(file, term));
    }

    /** What is known about a definition: `{ file, type, params, parents, … }`, with the terms of its own file. */
    facts(node) {
        const file = this.index.file(node.path);
        return file ? { file, ...own(file.defs, node.id.slice(node.path.length + 1)) } : null;
    }

    /** A type parameter becomes the type argument of the class that the member was found on. */
    substitute(value, { owner, receiver } = {}) {
        if (!value) return null;
        if (value.isSelf && receiver) return { ...receiver, isInstance: true, skipsOwn: false };
        if (value.param !== undefined) {
            const at = typeof value.param === "number" ? value.param : owner && this.facts(owner.node)?.typeParams?.indexOf(value.param);
            return owner?.args?.[at] ?? value;
        }
        if (value.signature && owner && !value.owner) return { ...value, owner, receiver };
        return value.args?.some((arg) => arg?.param !== undefined) ? { ...value, args: value.args.map((arg) => this.substitute(arg, { owner })) } : value;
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
        const type = this.held(value);
        return type?.node && !type.isInstance ? { ...type, isInstance: true } : type;
    }

    /** The result of a call. Calling a class creates an instance. */
    result(value) {
        if (!value || value.isOutside) return value;
        if (value.param !== undefined) return this.result(value.bound);
        if (value.node && !value.isInstance) {
            if (value.node.kind === "file") return OUTSIDE;
            if (isClass(value.node)) return { ...this.instance(this.unaliased(value)), isExact: true };
            const facts = this.facts(value.node), type = facts ? this.substitute(this.evaluate(facts.file, facts.type), value) : null;
            return FUNCTION_KINDS.has(value.node.kind) ? type : this.result(type);
        }
        const signature = this.signatureOf(value);
        return signature ? this.substitute(this.evaluate(signature.file, signature.result), signature) : null;
    }

    member(value, name) {
        const held = this.held(value);
        if (!held) return null;
        if (held.param !== undefined) return this.member(held.bound, name);
        if (held.members) return own(held.members, name) === undefined ? null : this.instance(this.evaluate(held.file, held.members[name]));
        if (held.isOutside) return this.memberOfArgs(held, name) ?? held;
        if (!held.node) return OUTSIDE;
        if (held.node.kind === "file") return this.index.exported(this, this.index.file(held.node.path), name);
        const found = this.memberOfClass(held, name);
        return found === undefined ? OUTSIDE : found;
    }

    /** An unknown container of something from the repository, such as a list or a promise, often passes its members on. */
    memberOfArgs({ args }, name) {
        for (const arg of args ?? []) {
            const type = this.held(arg);
            const found = type?.node && isClass(type.node) ? this.memberOfClass(type, name)
                : type?.isOutside ? this.memberOfArgs(type, name) : null;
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
            const node = this.ownMember(owner.node, name);
            return node ? { node, owner, receiver: type } : undefined;
        });
        if (definition) return definition;
        const stored = this.inherited(type, (owner) => {
            const facts = this.facts(owner.node), field = own(facts?.fields, name);
            return field === undefined ? undefined : this.substitute(this.instance(this.evaluate(facts.file, field)), { owner, receiver: type });
        });
        if (stored !== undefined) return stored;
        const target = this.unaliased(type);
        return target?.node === type.node ? undefined : this.member(target, name);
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

    parents(node, facts = this.facts(node)) { return (facts?.parents ?? []).map((term) => this.evaluate(facts.file, term)); }

    /** The class of a method that is written outside its class. */
    home(method) {
        const facts = this.facts(method);
        return (facts?.home != null && this.evaluate(facts.file, facts.home)?.node) || null;
    }

    ownMember(owner, name) {
        return this.index.node(`${owner.id}.${name}`) ?? this.index.named(name).find((node) => this.home(node) === owner) ?? null;
    }

    item(value) {
        const of = this.unaliased(this.held(value));
        if (of?.args?.length) return this.instance(of.args.at(-1));
        return of?.isOutside || (of && !of.isInstance) ? of : null;
    }

    at(value, position) {
        const of = this.unaliased(this.held(value));
        if (of?.tuple) return this.instance(of.tuple[position]);
        return of?.isOutside ? of : null;
    }

    passed(value, argument, parameter) {
        if (!value) return null;
        if (value.isOutside) return value;
        const isFunction = value.node && !value.isInstance && !isClass(value.node) && value.node.kind !== "file";
        const facts = isFunction ? this.facts(value.node) : null;
        const own = facts?.params ? { file: facts.file, params: facts.params, owner: value.owner, receiver: value.receiver } : this.signatureOf(this.held(value));
        if (!own?.params.length) return null;
        const callback = this.signatureOf(this.substitute(this.evaluate(own.file, own.params[Math.min(argument, own.params.length - 1)]), own));
        return callback ? this.instance(this.substitute(this.evaluate(callback.file, callback.params[parameter]), callback)) : null;
    }

    signatureOf(value) {
        const type = this.unaliased(value);
        return type?.signature ? { ...type.signature, file: type.file, owner: type.owner, receiver: type.receiver } : null;
    }
}
