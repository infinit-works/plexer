/**
 * One walk over a syntax tree that records what each definition is (its type, parameters, parents and fields) and every
 * use of a name. Local variables disappear: a use of `x` becomes the term of the value that `x` holds there.
 *
 * A language is a table:
 *   scopes      node type → "class", "function", "module" or "block"
 *   names       node types that name something by themselves
 *   typeNames   those of `names` that only name types, where a type and a value can share a name
 *   access      node type → [field of the object, field of the member name]
 *   calls       node type → field of the called expression
 *   carriers    node type → field of the expression that is called when the node is, as in `Box[int](1)`
 *   declare     node type → (node, declare) for nodes that introduce names, fields or parents
 *   terms       node type → (node, terms) for other expressions and types
 *   isType      (node) → whether everything below is a type annotation, which has no effect at run time
 *   builtins    names of the language itself
 *   skip        node types without uses, such as imports
 *   definitionOf, nameOf, resultOf   (node) → node, where the defaults do not fit
 *   sourceOf    (node) → the definition that the uses in a node belong to, such as the function below a decorator
 *   declaredType  (function node) → the function type that is declared for it elsewhere, as in `const run: Handler = …`
 *   returned    (function node) → the nodes of the values it returns, for a function without a declared result
 *   hasExports       whether another file sees only what this one exports
 *   implicitSelf     whether a bare name can be a member of the enclosing class
 *   seesClassBody    whether code in the body of a class, outside its methods, sees the members by their bare names
 *   sharesNames      whether a variable belongs to its whole function, also before its first value
 */
import { Terms } from "./terms.js";

export const USE = Object.freeze({ CALL: 1, MEMBER: 2, TYPE: 4, EXTENDS: 8, IMPLEMENTS: 16 });
const UNKNOWN = () => null;

/** Keeps the first value of a key. A name in the code can be that of an inherited property, such as `constructor`. */
function keep(object, key, value) { if (!Object.hasOwn(object, key)) object[key] = value; }

class Scope {
    constructor(kind, parent, suffix) {
        this.kind = kind;
        this.parent = parent;
        this.suffix = suffix;
        this.names = new Map();
        this.params = [];
        this.self = null;
    }

    /** The nearest scope that satisfies the test, starting here. */
    closest(test) {
        let scope = this;
        while (scope && !test(scope)) scope = scope.parent;
        return scope;
    }

    get enclosingClass() { return this.closest((s) => s.kind === "class"); }
    get enclosingFunction() { return this.closest((s) => s.kind !== "block"); }

    bind(name, binding) {
        const known = this.names.get(name);
        if (known) known.push(binding);
        else this.names.set(name, [binding]);
    }
}

/**
 * Finds the binding of a name for a use at `position`. A closure can run later, so it sees the last value. With
 * `sharesNames`, a use before the first value still means that variable.
 */
function lookup(name, from, position, { sharesNames, seesClassBody }) {
    let isOuter = false;
    for (let scope = from; scope; scope = scope.parent) {
        let bindings = scope.names.get(name);
        if (bindings && scope.kind === "class" && (scope !== from || !seesClassBody)) bindings = bindings.filter((b) => b.isTypeParameter);
        if (bindings?.length) {
            const known = isOuter ? bindings.at(-1) : bindings.findLast((b) => b.start <= position);
            if (known) return known;
            if (sharesNames || scope.kind === "module") return bindings[0];
        }
        if (scope.kind === "function") isOuter = true;
    }
    return null;
}

/** What a language table sees while it declares names: `declare.variable(node.childForFieldName("name"), …)`. */
class Declare {
    constructor(collector) { this.collector = collector; }

    /**
     * `value` gets the terms of the file and returns the term of the variable. Up to the end of `after`, the name still means
     * what it did before, as in `let x = x.trim()`.
     */
    variable(name, value = UNKNOWN, { isTyped = false, isTypeParameter = false, after = null } = {}) {
        if (!name) return;
        this.collector.declared.add(name);
        const scope = this.scope.enclosingFunction.outerNames?.has(name.text) ? this.collector.scopes[0] : this.scope;
        scope.bind(name.text, { start: after ? after.endIndex : name.startIndex, value, isTyped, isTypeParameter, scope, suffix: this.collector.definitions.byName.get(name) });
    }

    /** The function writes to the variable of the module, as after `global` in Python. */
    outer(name) { (this.scope.enclosingFunction.outerNames ??= new Set()).add(name.text); }

    /** A name that is not a use, such as the one of a keyword argument. */
    label(name) { this.collector.declared.add(name); }

    /** A parameter counts for the type of its function, even without a name. */
    parameter(name, value = UNKNOWN) {
        this.variable(name, value, { isTyped: true });
        this.scope.params.push(value);
    }

    /** A new value for a variable. Its declared type stays, and a closure changes the variable of the outer function. */
    assign(name, value, { after = null } = {}) {
        const known = this.collector.lookup(name.text, this.scope, name.startIndex);
        if (!known) { this.variable(name, value, { after }); return; }
        if (known.isTyped || known.suffix !== undefined) return;
        const isLocal = known.scope.enclosingFunction === this.scope.enclosingFunction;
        (isLocal ? this.scope : known.scope).bind(name.text, { ...known, start: after ? after.endIndex : name.startIndex, value });
    }

    typeParameter(name, bound = UNKNOWN) {
        if (!name) return;
        this.variable(name, (t) => t.param(name.text, bound(t)), { isTypeParameter: true });
        this.typeParameters([name.text]);
    }

    /** The order of type parameters that are declared elsewhere. */
    typeParameters(names) { (this.scope.typeParams ??= []).push(...names); }

    /** A field of the enclosing class. The first value with a type counts. */
    field(name, value) {
        const owner = this.scope.enclosingClass;
        if (owner) this.collector.fields.push({ owner, name, value });
    }

    /** A type that the enclosing class extends or implements, named at `node`. */
    parent(node, value, relation = USE.EXTENDS) {
        const owner = this.scope.enclosingClass;
        if (owner) (owner.parents ??= []).push({ line: node.startPosition.row + 1, value, relation });
    }

    /** A type gets a parent outside its own definition, as with `impl Display for Point`. */
    implement(node, type, parent) { this.collector.implementations.push({ line: node.startPosition.row + 1, type, parent }); }

    /** The name of a type that gets members here. That is no use of the type in the file that defines it. */
    reopen(name) { this.collector.reopened.add(name); }

    /** A macro, or a module with macros, that is not only for its own file. */
    share(value) { this.collector.shared.push(value); }

    /** All names of `value` can be used in this file, as with `use shapes::*`. */
    star(value) { this.collector.stars.push(value); }

    suffixOf(node) { return this.collector.definitions.byDeclaration.get(node); }

    /** The class of a method that is written outside its class. */
    home(value) { this.scope.home = value; }

    /** The use of a name that `terms` can't work out from its place in the tree, such as a key in a literal. */
    use(name, value) {
        this.collector.pending.push({ node: name, name, value, source: this.source, isType: false });
    }

    /** A name that other files can import. */
    export(name, value) { (this.scope.exports ??= []).push([name, value]); }

    /** A way to call the values of a type, such as `(event: Event): void` in an interface. */
    signature(scope, value) { (scope.signatures ??= []).push(value); }

    /** The type that the enclosing definition is another name for. */
    alias(value) { this.scope.alias = value; }
}

class Collector extends Terms {
    constructor(language, definitions, imports) {
        super();
        this.language = language;
        this.definitions = definitions;
        this.imports = imports;
        this.declared = new Set();
        this.pending = [];
        this.fields = [];
        this.implementations = [];
        this.stars = [];
        this.shared = [];
        this.reopened = new Set();
        this.scopes = [];
        this.declare = new Declare(this);
    }

    lookup(name, scope, position) { return lookup(name, scope, position, this.language); }

    open(kind, parent, suffix) {
        const scope = new Scope(kind, parent, suffix);
        this.scopes.push(scope);
        return scope;
    }

    openFor(node, kind, outer) {
        const { language, definitions } = this;
        if (kind === "block") return this.open(kind, outer);
        const definition = language.definitionOf?.(node) ?? node;
        const suffix = definitions.byDeclaration.get(definition);
        const name = language.nameOf ? language.nameOf(node) : node.childForFieldName("name");
        const scope = this.open(kind, outer, suffix);
        scope.node = node;
        if (name) {
            this.declared.add(name);
            if (language.names.has(name.type)) outer.bind(name.text, { start: 0, isDefinition: true, suffix, scope: outer, value: (t) => (kind === "function" ? t.signature(scope) : null) });
        }
        return scope;
    }

    visit(node, scope, source, isType) {
        const { language } = this, { type } = node;
        node.scope = scope;
        if (language.skip.has(type)) {
            this.declare.scope = scope;
            language.declare[type]?.(node, this.declare);
            return;
        }
        const suffix = this.definitions.byDeclaration.get(language.sourceOf?.(node) ?? node);
        if (suffix !== undefined) source = suffix;
        isType ||= language.isType(node);
        const kind = language.scopes[type];
        if (kind) {
            scope = this.openFor(node, kind, scope);
            node.opens = scope;
        }
        this.declare.scope = scope;
        this.declare.source = source;
        language.declare[type]?.(node, this.declare);
        const access = language.access[type];
        const name = access ? node.childForFieldName(access[1]) : language.names.has(type) && !language.builtins.has(node.text) ? node : null;
        if (name && !this.declared.has(name)) this.pending.push({ node, name, source, isType });
        for (const child of node.namedChildren) if (!access || child !== name) this.visit(child, scope, source, isType);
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

    read(node) {
        const { language } = this, access = language.access[node.type];
        if (language.names.has(node.type)) return this.named(node.text, node.scope, node.startIndex, language.typeNames?.has(node.type), this.isCalled(node));
        if (access && !language.terms[node.type]) return this.get(this.of(node.childForFieldName(access[0])), node.childForFieldName(access[1])?.text);
        return language.terms[node.type]?.(node, this) ?? null;
    }

    /** A value of the type that a type annotation names. */
    type(node) { return this.instance(this.of(node)); }

    named(name, scope, position, isType, isCall) {
        let binding = this.lookup(name, scope, position);
        // In Rust, a module and an imported function can have the same name.
        if (isCall && binding?.isDefinition) binding = binding.scope.names.get(name).find((b) => b.isAlias) ?? binding;
        if (binding) {
            const known = this.bound(binding, isType);
            // `try: import x` and then `x = None`.
            return known === null && binding.scope.kind === "module" && this.imports.has(name) ? this.name(name, isType) : known;
        }
        const free = this.language.builtins.has(name) ? this.literal() : this.name(name, isType);
        if (!this.language.implicitSelf) return free;
        const members = [];
        for (let owner = scope.enclosingClass; owner; owner = owner.parent?.enclosingClass) members.push(this.get(this.self(owner), name));
        return this.first([...members, free]);
    }

    bound(binding, isType) {
        if (binding.suffix !== undefined) return this.def(binding.suffix, isType);
        if (binding.term === undefined) {
            binding.term = null;
            binding.term = binding.value(this);
        }
        return binding.term;
    }

    self(scope) {
        const owner = scope?.enclosingClass;
        if (!owner) return null;
        // An anonymous class has at least the members of its parent.
        const known = () => owner.self?.(this) ?? this.instance(owner.parents?.[0].value(this));
        return owner.suffix === undefined ? known() : this.add(["self", owner.suffix]);
    }

    class(scope) {
        const suffix = scope.enclosingClass?.suffix;
        return suffix === undefined ? null : this.def(suffix);
    }

    super(scope) {
        const suffix = scope?.enclosingClass?.suffix;
        return suffix === undefined ? null : this.add(["super", suffix]);
    }

    /** The definition at a node, or the signature of a function that has none. */
    definition(node) {
        const suffix = this.definitions.byDeclaration.get(this.language.definitionOf?.(node) ?? node);
        return suffix === undefined ? node.opens?.kind === "function" ? this.signature(node.opens) : null : this.def(suffix);
    }

    signature(scope) { return this.function(this.params(scope), this.result(scope)); }

    params(scope) { return scope.params.map((value) => value(this)); }

    /** The declared result of a function, or the one value that all its returns give. */
    result(scope) {
        const { language } = this, { node } = scope;
        const declared = language.resultOf(node);
        if (declared) return this.type(declared);
        const returned = language.returned?.(node) ?? [];
        const terms = new Set(returned.map((value) => this.of(value)));
        return terms.size === 1 ? [...terms][0] : null;
    }

    /**
     * Parents that are given outside the type. For a type of this file they join its own. Otherwise this returns them as
     * pairs of terms.
     */
    implemented() {
        const scopes = new Map(this.scopes.filter((s) => s.suffix !== undefined).map((s) => [s.suffix, s])), elsewhere = [];
        for (const { line, type, parent } of this.implementations) {
            let of = type(this);
            while (this.list[of]?.[0] === "with") of = this.list[of][1];
            const scope = this.list[of]?.[0] === "def" ? scopes.get(this.list[of][1]) : null;
            if (scope) (scope.parents ??= []).push({ line, value: parent, relation: USE.IMPLEMENTS });
            else if (of != null && parent(this) != null) elsewhere.push([of, parent(this), line]);
        }
        return elsewhere;
    }

    facts() {
        const facts = new Map(), of = (suffix) => facts.get(suffix) ?? facts.set(suffix, {}).get(suffix);
        const set = (suffix, key, value) => { if (value != null && value?.length !== 0) of(suffix)[key] ??= value; };
        const known = this.scopes.filter((scope) => scope.suffix !== undefined), functions = new Set(known.filter((s) => s.kind === "function").map((s) => s.suffix));
        for (const scope of known.filter((s) => s.kind === "function")) {
            set(scope.suffix, "type", this.result(scope));
            if (scope.params.length) set(scope.suffix, "params", this.params(scope));
            set(scope.suffix, "home", scope.home?.(this));
            set(scope.suffix, "typeParams", scope.typeParams);
            set(scope.suffix, "signature", this.of(this.language.declaredType?.(scope.node)));
        }
        for (const scope of known.filter((s) => s.kind !== "function")) {
            set(scope.suffix, "typeParams", scope.typeParams);
            set(scope.suffix, "parents", (scope.parents ?? []).map(({ value }) => value(this)).filter((t) => t != null));
            set(scope.suffix, "alias", scope.alias?.(this));
            set(scope.suffix, "signatures", scope.signatures?.map((value) => value(this)));
            for (const [name, value] of scope.exports ?? []) {
                const term = value(this);
                if (term != null) keep(of(scope.suffix).exports ??= {}, name, term);
            }
            this.nameFacts(scope, set, of, functions);
        }
        for (const { owner, name, value } of this.fields) {
            if (owner.suffix === undefined) continue;
            const term = value(this);
            if (term == null) continue;
            const own = `${owner.suffix}.${name}`;
            if (this.definitions.suffixes.has(own)) set(own, "type", term);
            else keep(of(owner.suffix).fields ??= {}, name, term);
        }
        return Object.fromEntries(facts);
    }

    /** Variables of a module or a class: a fact of their own definition, or a field of the module or class. */
    nameFacts(scope, set, of, functions) {
        for (const [name, bindings] of scope.names) {
            const binding = bindings.findLast((b) => b.isTyped || b.isAlias) ?? bindings.at(-1);
            if (binding.isDefinition) continue;
            const term = binding.value(this);
            if (binding.suffix !== undefined) { if (!functions.has(binding.suffix)) set(binding.suffix, "type", term); }
            else if (term != null) keep(of(scope.suffix).fields ??= {}, name, term);
        }
    }

    isCalled(node) {
        while (node.fieldName != null && this.language.carriers?.[node.parent?.type] === node.fieldName) node = node.parent;
        const { parent } = node;
        return Boolean(parent) && node.fieldName != null && this.language.calls[parent.type] === node.fieldName;
    }

    uses() {
        const uses = new Map(), add = (source, ...use) => { if (!uses.has(source)) uses.set(source, []); uses.get(source).push(...use); };
        for (const { suffix, parents = [] } of this.scopes) {
            for (const { line, value, relation } of suffix === undefined ? [] : parents) {
                const term = value(this);
                if (term != null) add(suffix, line, relation, term);
            }
        }
        for (const { node, name, value, source, isType } of this.pending) {
            const isMember = node !== name;
            if (!isMember && !value) {
                const binding = this.lookup(name.text, node.scope, node.startIndex);
                if (binding && binding.suffix === undefined && binding.scope.kind !== "module" && !binding.isAlias) continue;
            }
            const isCall = this.isCalled(node), term = value ? value(this) : this.of(node);
            // An unknown receiver still leaves the name of the called method to go by.
            const known = term ?? (isMember && isCall ? this.add(["get", null, name.text]) : null);
            if (known == null || (this.reopened.has(name) && this.list[known][0] === "def")) continue;
            const flags = (isCall ? USE.CALL : 0) | (isMember ? USE.MEMBER : 0) | (isType ? USE.TYPE : 0);
            add(source, name.startPosition.row + 1, flags, known);
        }
        return Object.fromEntries(uses);
    }
}

/**
 * The definitions of a file: the part of each id after "#", by the syntax node of the definition and by the node of its
 * name.
 */
export class Definitions {
    constructor() {
        this.byDeclaration = new Map();
        this.byName = new Map();
        this.suffixes = new Set();
    }

    add(id, node, name) {
        const suffix = id.slice(id.indexOf("#") + 1);
        this.suffixes.add(suffix);
        if (!this.byDeclaration.has(node)) this.byDeclaration.set(node, suffix);
        if (name) this.byName.set(name, suffix);
    }
}

export function collectTypes(root, language, definitions, imports) {
    const collector = new Collector(language, definitions, imports);
    collector.visit(root, collector.open("module", null, ""), "", false);
    const parents = collector.implemented(), defs = collector.facts(), uses = collector.uses();
    for (const [, parent, line] of parents) (uses[""] ??= []).unshift(line, USE.IMPLEMENTS, parent);
    const [stars, shared] = [collector.stars, collector.shared].map((values) => values.map((value) => value(collector)).filter((term) => term != null));
    return {
        terms: collector.list, defs, imports: Object.fromEntries(imports), uses,
        ...(parents.length ? { parents: parents.map(([type, parent]) => [type, parent]) } : {}), ...(stars.length ? { stars } : {}), ...(shared.length ? { shared } : {}),
    };
}
