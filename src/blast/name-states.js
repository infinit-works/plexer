/** Whether a name that code uses is there: a variable, an import, or the member of a class, a module or an object. */
import { WHOLE } from "../graph/types/terms.js";
import { lastName, moduleOf } from "./project.js";
import { isTypeScript } from "./shape-fit.js";

const UNKNOWN = Object.freeze({});
const isNothing = (value) => value === null || Boolean(value.isOutside && !value.isField && !value.from && !value.args && !value.isResult);

/** Whether a file can't use a definition that is not exported, for languages without a word such as `private`. */
const HIDES = {
    typescript: (_path, _node, isNamed) => isNamed, tsx: (_path, _node, isNamed) => isNamed,
    rust: (path, node) => !path.startsWith(moduleOf(node.path)), elixir: () => true,
};

/** `isNamed` says that the file asks another file for the name, as with an import. */
function isHidden(file, node, isNamed) {
    if (node.path === file.path) return false;
    return /^[^("'=]*\b(?:file)?private\b/.test(node.signature) || (!node.exported && Boolean(HIDES[file.lang]?.(file.path, node, isNamed)));
}

/** Whether a parent from outside can have this member as well. In some languages, a method says so, and a field never does in Rust. */
export function canInherit({ evaluator }, { lang, language }, node) {
    if (language.replacesByName) return Boolean(node) && evaluator.facts(node).replaces === "interface";
    return !/^(?:c_sharp|kotlin)$/.test(lang) || !node || /\boverride\b/.test(node.signature);
}

/** In TypeScript, a class does not get what an interface asks for. */
const isOnlyAskedFor = (file, holder, value) => /^t/.test(file.lang) && holder.kind === "class" && value.owner?.node.kind === "interface";

/** Whether a file lists a name in its exports, as in `exports.save = store`. */
const lists = ({ repository }, node, name) => node?.kind === "file" && Object.hasOwn(repository.file(node.path)?.defs[""]?.exports ?? {}, name);

/**
 * The state of a name with this value. The `holder` is what has the name, if known: a class, or the file that was asked. With `isListed`,
 * that offers it by this name.
 */
function stateWith(value, isMissing, file, name, holder = null, isListed = false) {
    if (isMissing) return { missing: name, holder };
    const node = value?.isInstance ? null : value?.node, isNamed = holder ? holder.kind === "file" : true;
    return { isFound: true, node: value?.node, hidden: node && !isListed && isHidden(file, node, isNamed) ? node.name : null };
}

/**
 * Whether what a term names is there: `{ isFound }`, with `hidden` for something that this file can't use, or `{ missing, holder }` with the
 * name that is not there. That is only known when everything else about the place is.
 */
export function stateOf(linker, file, term) {
    const { evaluator, repository } = linker, [op, a, b] = file.terms[term];
    if (op === "with" || op === "given") return stateOf(linker, file, a);
    if (op === "first") {
        const states = a.map((one) => stateOf(linker, file, one));
        return states.find(({ isFound }) => isFound) ?? (states.every(({ missing }) => missing) ? states.at(-1) : UNKNOWN);
    }
    if (op === "name") {
        const value = repository.free(evaluator, file, a, b), imported = file.imports.get(a);
        return imported ? importState(linker, file, imported, value) : stateWith(value, isNothing(value), file, a);
    }
    if (op === "global") { const value = repository.global(evaluator, file, a); return stateWith(value, isNothing(value), file, a); }
    if (op !== "get" || a === null) return UNKNOWN;
    const holder = evaluator.held(evaluator.evaluate(file, a)), [inner, specifier] = file.terms[a];
    if (inner === "module" && (!holder || holder.isOutside)) return importState(linker, file, { specifier, name: b });
    if (holder === null) { const state = stateOf(linker, file, a); return state.missing ? state : UNKNOWN; }
    const states = (holder.anyOf ?? [holder]).map((one) => memberState(linker, file, one, b));
    return states.find(({ missing }) => !missing) ?? states[0];
}

/** The state of a name in `{ save, load }`, when that lists all it has. */
function memberOfObject(evaluator, file, holder, name) {
    const value = evaluator.memberFor(file, holder, name);
    if (value === null && (holder.isOpen || !/^t/.test(file.lang))) return UNKNOWN;
    return stateWith(value, value === null, file, name, evaluator.index.node(holder.file.path), true);
}

function memberState(linker, file, holder, name) {
    const { evaluator, repository } = linker;
    if (holder?.members && !holder.node) return memberOfObject(evaluator, file, holder, name);
    if (!holder?.node || holder.isInferred || holder.isGuess) return UNKNOWN;
    const value = evaluator.memberFor(file, holder, name), isModule = holder.node.kind === "file" || repository.isModule(holder.node);
    if (!isNothing(value) && !isOnlyAskedFor(file, holder.node, value)) {
        return value.isOutside && !value.isField ? UNKNOWN : stateWith(value, false, file, name, holder.node, lists(linker, holder.node, name));
    }
    if (answersAll(linker, holder)) return UNKNOWN;
    const own = (holder.node.kind === "module" && evaluator.unaliased(holder)?.node) || holder.node; // A module can have a file of its own.
    return { ...stateWith(value, true, file, name, own), from: isModule ? own.path : null, isInherited: !isModule && evaluator.outsideParents(holder).length > 0 };
}

/** What an import gives. When the other file has code for any name, nothing is missing there. */
export function importState(linker, file, entry, value = linker.repository.imported(linker.evaluator, file, entry)) {
    const { evaluator, repository } = linker, target = repository.target(file, entry.specifier), from = repository.node(target?.path);
    const whole = target?.defs[""]?.exports?.[WHOLE];
    // `module.exports = app` also offers the members of `app`.
    const added = whole === undefined || entry.isDefault ? null : evaluator.memberFor(target, evaluator.evaluate(target, whole), entry.name);
    if (!isNothing(added)) return stateWith(added, false, file, entry.name, from, true);
    // What `require` gives for a file without a default export is the file.
    const isMissing = value === null || Boolean(entry.isDefault && value.node?.kind === "file" && isTypeScript(file.path));
    if (isMissing && from && answersAll(linker, { node: from })) return UNKNOWN;
    return { ...stateWith(value, isMissing, file, entry.name, from, lists(linker, from, entry.name)), from: from?.path };
}

/** Whether a file can have any name: it passes on all names of a file that is not known, or exports a value that is built elsewhere. */
export function isOpen(linker, path, seen = new Set()) {
    const { evaluator, repository } = linker, file = repository.file(path), whole = file?.defs[""]?.exports?.[WHOLE];
    if (!file || seen.has(path)) return !file;
    seen.add(path);
    const value = whole === undefined ? UNKNOWN : evaluator.held(evaluator.evaluate(file, whole));
    if (!value || value.isOutside || value.isGuess || value.isOpen) return true;
    return repository.starTargets(file).some((target) => !target || isOpen(linker, target.path, seen));
}

/** Whether a class or module has code that runs for members it does not define, such as `__getattr__`. */
function answersAll(linker, holder) {
    const { evaluator, repository } = linker;
    const { catchAll = [] } = repository.file(holder.node.path)?.language ?? {};
    if (holder.node.kind === "file") return catchAll.some((name) => repository.node(`${holder.node.path}#${name}`));
    return catchAll.some((name) => [true, false].some((isInstance) => evaluator.memberOfClass({ ...holder, isInstance }, name)));
}

/** The name that the code has for a term. */
export function nameAt(file, term) {
    const [op, a, b] = file.terms[term];
    switch (op) {
        case "with": case "given": return nameAt(file, a);
        case "first": return nameAt(file, a[0]);
        case "get": return b;
        case "def": return lastName(a);
        default: return a;
    }
}
