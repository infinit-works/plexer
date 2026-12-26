/** Which files an edit can give other links, so that an update does not have to link all of them again. */
import { mapTerm } from "./terms.js";
import { TYPE_LANGUAGES } from "./languages.js";
import { ensureMapSet } from "../../util/id.js";

const typesOf = (rawEdges) => rawEdges.find(({ types }) => types)?.types ?? { terms: [], defs: {} };
/** The letters of a name, without what marks it as a macro (`ǃ`) or a question. */
const wordsOf = (text) => text.split(/[^\p{L}\p{N}_]+|ǃ/u).filter(Boolean);

/** Numbers for terms that are the same for equal terms in two versions of a file, wherever these have them. */
class Shapes {
    constructor() { this.numbers = new Map(); }

    number(value) {
        const key = JSON.stringify(value);
        if (!this.numbers.has(key)) this.numbers.set(key, this.numbers.size);
        return this.numbers.get(key);
    }

    /** Returns a function for the numbers of these terms, also of those in lists and objects. */
    reader(terms) {
        const known = [];
        const read = (term) => {
            if (known[term] === undefined) {
                known[term] = "again"; // a function that returns what itself returns
                known[term] = this.number(mapTerm(terms[term], read));
            }
            return known[term];
        };
        return (value) => mapTerm(["any", value], read);
    }
}

/** What others see of a file: the shape of everything with a name, and of what can matter to files that do not have the name. */
function outline({ nodes, rawEdges }, shapes) {
    const names = new Map(), kinds = new Map(), types = typesOf(rawEdges), read = shapes.reader(types.terms), parents = [];
    const add = (name, ...shape) => names.set(name, shapes.number([names.get(name) ?? null, ...shape]));
    for (const { id, path, kind, name, exported, owner, signature, declaration } of nodes) {
        if (id === path) continue;
        add(id.slice(path.length + 1), kind, name, exported, owner, signature, declaration);
        kinds.set(id.slice(path.length + 1), kind);
    }
    for (const [suffix, { fields = {}, exports = {}, parents: own, arity, ...facts }] of Object.entries(types.defs)) {
        if (own) parents.push([suffix, read(own)]);
        if (suffix) add(suffix, read(facts), arity);
        for (const [name, term] of Object.entries(fields)) add(suffix ? `${suffix}.${name}` : name, "field", read(term));
        for (const [name, term] of Object.entries(exports)) add(name, "export", read(term));
    }
    for (const [name, imported] of Object.entries(types.imports ?? {})) add(name, "import", imported);
    for (const [space, suffixes] of Object.entries(types.namespaces ?? {})) for (const suffix of suffixes) add(suffix, "in", space);
    const { namespace, namespaces = {}, packageName, stars, globalStars, shared, methods, includes, names: fullNames, parents: elsewhere = [] } = types;
    const between = rawEdges.filter(({ relation }) => ["imports", "reexports", "asset_link", "dynamic_load"].includes(relation)).map(({ line, ...edge }) => JSON.stringify(edge));
    const modules = Object.entries(types.defs).filter(([, { alias }]) => types.terms[alias]?.[0] === "module").map(([suffix, { alias }]) => [suffix, types.terms[alias]]);
    const whole = [parents, elsewhere.map(([type, parent]) => read([type, parent])), namespace, Object.keys(namespaces), packageName, [stars, globalStars, shared, methods].map(read), includes, fullNames, [...new Set(between)].sort(), modules];
    return { names, kinds, whole: whole.map((one) => JSON.stringify(one)) };
}

/** All words of a file, and what each of its definitions depends on. */
class Mentions {
    constructor(path, rawEdges) {
        this.path = path;
        this.types = typesOf(rawEdges);
        this.words = new Set();
        const add = (text) => { for (const word of wordsOf(text)) this.words.add(word); };
        for (const { name, qualifier, localName } of rawEdges) for (const text of [name, qualifier, localName]) if (typeof text === "string") add(text);
        for (const [op, ...parts] of this.types.terms) mapTerm([op, ...(op === "module" ? parts.slice(1) : parts)], () => 0, add);
        for (const { name, isDefault } of Object.values(this.types.imports ?? {})) add(isDefault ? "default exports" : name ?? "");
        this.passedOn = rawEdges.filter(({ relation }) => relation === "reexports");
    }

    /** The words of each definition, with those of all terms that it is made of. */
    get definitions() {
        if (this.known) return this.known;
        this.known = new Map();
        const { terms, defs, imports = {}, parents = [] } = this.types;
        const collect = (name, value) => {
            const words = ensureMapSet(this.known, name), seen = new Set(), add = (text) => { for (const word of wordsOf(text)) words.add(word); };
            const visit = (term) => { if (!seen.has(term)) { seen.add(term); mapTerm(terms[term], visit, add); } };
            mapTerm(["any", value], visit, add);
        };
        for (const [suffix, { fields = {}, exports = {}, parents: own, arity, ...facts }] of Object.entries(defs)) {
            if (own) collect(PARENTS, own);
            if (suffix) collect(suffix, facts);
            for (const [name, term] of Object.entries(fields)) collect(suffix ? `${suffix}.${name}` : name, term);
            for (const [name, term] of Object.entries(exports)) collect(name, term);
        }
        for (const [name, { name: from, isDefault }] of Object.entries(imports)) ensureMapSet(this.known, name).add(isDefault ? "default" : from ?? "");
        for (const { exportedName, localName, isDefault } of this.passedOn) if (exportedName) ensureMapSet(this.known, exportedName).add(isDefault ? "default" : localName ?? "");
        const { stars, globalStars, shared, methods } = this.types;
        collect(PARENTS, [parents.map(([type, parent]) => [type, parent]), stars, globalStars, shared, methods].filter(Boolean));
        return this.known;
    }
}

const PARENTS = Symbol("what a file has for all others");

/** The names that a change of a definition can matter to. Null when it can matter without any. */
function namesFor(suffix, kind, language) {
    const last = suffix.replace(/~\d+$/, "").split(".").at(-1), words = wordsOf(last), owner = suffix.split(".").at(-2);
    if (!words.length || /^operator\b/.test(last) || kind === "module") return null;
    if (language?.isStructural && kind !== "function" && kind !== "variable" && kind !== undefined) return null;
    if (last === language?.callMember) return null;
    const accessed = language?.accessors && /^(?:get|set|is)(\p{Lu}.*)$/u.exec(last)?.[1];
    return [...words, ...(accessed ? [accessed[0].toLowerCase() + accessed.slice(1)] : []), ...(owner ? wordsOf(owner.replace(/~\d+$/, "")) : [])];
}

/** What each file says with names. The same record always says the same. */
const mentions = new WeakMap();
function mentionsOf(path, rawEdges) {
    const key = rawEdges.find(({ types }) => types)?.types;
    if (!key || !mentions.has(key)) {
        const own = new Mentions(path, rawEdges);
        if (!key) return own;
        mentions.set(key, own);
    }
    return mentions.get(key);
}

/**
 * What can mean something else after some files changed, or null for everything: the `files`, and the `names` that lead to a change. `edits` have
 * the path of each file, what it said (`old`) and says (`now`), and `others` are the raw edges of all other files.
 */
export function affectedBy(edits, others) {
    const shapes = new Shapes(), names = new Set();
    for (const { old, now } of edits) {
        const [before, after] = [old, now].map((file) => outline(file, shapes)), language = TYPE_LANGUAGES[now.rawEdges.find(({ types }) => types)?.lang];
        if (before.whole.some((one, i) => one !== after.whole[i])) return null;
        for (const name of new Set([...before.names.keys(), ...after.names.keys()])) {
            if (before.names.get(name) === after.names.get(name)) continue;
            const own = namesFor(name, after.kinds.get(name) ?? before.kinds.get(name), language);
            if (!own) return null;
            for (const one of own) names.add(one);
        }
    }
    const affected = new Set(), all = names.size ? [...others, ...edits.flatMap(({ now }) => now.rawEdges)] : [];
    const files = [...Map.groupBy(all, ({ file }) => file)].map(([path, own]) => mentionsOf(path, own));
    for (let size = -1; size !== names.size;) {
        size = names.size;
        for (const file of files) {
            if (file.words.isDisjointFrom(names)) continue;
            affected.add(file.path);
            for (const [name, words] of file.definitions) {
                if (words.isDisjointFrom(names)) continue;
                if (name === PARENTS) return null;
                for (const word of wordsOf(name.replace(/~\d+$/, "").split(".").at(-1))) names.add(word);
            }
        }
    }
    return { files: affected, names };
}
