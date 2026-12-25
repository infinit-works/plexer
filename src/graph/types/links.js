/** Turns the uses that `collect.js` recorded into links between definitions. */
import { containerLangOf, reachable } from "../languages.js";
import { USE } from "./collect.js";
import { CLASS_KINDS, Evaluator, OUTSIDE } from "./evaluate.js";
import { Subtypes } from "./subtypes.js";
import { TYPE_LANGUAGES } from "./languages.js";
import { resolveImportTargetForFile } from "../resolve/imports.js";

/** A Vue, Svelte or Astro file is itself the thing that others use. */
const isComponent = (path) => Boolean(containerLangOf(path));

/** The definitions of the repository and what each file says about them. */
class Repository {
    constructor(records, resolution, options) {
        this.resolution = resolution;
        this.options = options;
        this.files = new Map();
        this.parentsOf = new Map();
        for (const record of records) {
            this.files.set(record.file, {
                ...record.types, path: record.file, language: TYPE_LANGUAGES[record.lang],
                imports: new Map(Object.entries(record.types.imports)), values: [], depths: [],
            });
        }
    }

    /** Reads the parents that types get outside their own file, before anything asks for the members of a type. */
    readImplementations(evaluator) {
        const found = [];
        for (const file of this.files.values()) {
            for (const [type, parent] of file.parents ?? []) found.push([evaluator.valueOf(file, type)?.node, evaluator.valueOf(file, parent)]);
        }
        for (const [node, parent] of found) if (node && parent) this.parentsOf.set(node, [...this.implemented(node), parent]);
    }

    implemented(node) { return this.parentsOf.get(node) ?? []; }

    node(id) { return this.resolution.byId.get(id); }
    named(name) { return this.resolution.globalName.get(name) ?? []; }
    file(path) { return this.files.get(path); }

    classes() { return this.nodes().filter((node) => CLASS_KINDS.has(node.kind)); }
    members(owner) { return this.nodes(owner.path).filter((node) => node.id.startsWith(`${owner.id}.`) && !node.id.includes(".", owner.id.length + 1)); }

    /** The definitions with the same place and name, such as a getter and its setter. */
    variants(node) {
        const id = node.id.replace(/~\d+$/, ""), all = [this.node(id)];
        for (let i = 2, next; (next = this.node(`${id}~${i}`)); i++) all.push(next);
        return all;
    }

    /** The definitions behind a member. Signatures of an overloaded method step aside for the method with a body. */
    implementations(node) {
        const all = this.variants(node), withBody = all.filter((n) => !n.declaration);
        return withBody.length ? withBody : all;
    }

    /** The definitions of one file, or of all files. */
    nodes(path) {
        if (!this.byPath) {
            this.byPath = Map.groupBy(this.resolution.byId.values(), (node) => node.path);
        }
        return path ? this.byPath.get(path) ?? [] : [...this.files.keys()].flatMap((p) => this.byPath.get(p) ?? []);
    }

    /** What is known about the file that an import names, or null when it is outside the repository. */
    target(file, specifier) {
        const path = resolveImportTargetForFile(specifier, file.path, this.resolution, this.options);
        return this.files.get(path) ?? null;
    }

    /** A name of another file that needs no import, as in a Go package. */
    visible(evaluator, file, name) {
        const { isVisible, macroName } = file.language, macro = macroName?.(name);
        if (macro) {
            const root = ({ path }) => this.around(this.file(path), "crate"), own = root(file);
            const found = this.named(macro).filter((node) => this.sharedMacros(evaluator).has(node)), near = found.filter((node) => root(node) === own);
            return near.length === 1 ? { node: near[0] } : found.length === 1 ? { node: found[0] } : null;
        }
        if (!isVisible) return null;
        const node = this.named(name).find(({ id, path }) => path !== file.path && id === `${path}#${name}` && reachable(file.path, path) && isVisible(file.path, path));
        return node ? { node } : null;
    }

    sharedMacros(evaluator) {
        if (!this.macros) {
            const isMacro = (node) => node.signature?.startsWith("macro_rules!");
            const shared = [...this.files.values()].flatMap((file) => (file.shared ?? []).map((term) => evaluator.unaliased(evaluator.valueOf(file, term))?.node));
            this.macros = new Set(shared.flatMap((node) => (node?.kind === "file" ? this.nodes(node.path).filter(isMacro) : node ?? [])));
        }
        return this.macros;
    }

    /** The files whose names a file has without listing them, as with `from app import *`. */
    starred(file) {
        const reexports = this.resolution.reexportsByFile.get(file.path) ?? [];
        return reexports.filter((r) => r.star && !r.exportedName).map((r) => this.target(file, r.specifier)).filter(Boolean);
    }

    fromStars(evaluator, file, name, seen = new Set()) {
        for (const star of file.stars ?? []) {
            const of = evaluator.unaliased(evaluator.evaluate(file, star));
            const value = of?.node?.kind === "file" ? this.exported(evaluator, this.file(of.node.path), name, seen) : of?.node && evaluator.member(of, name);
            if (value && !value.isOutside) return value;
        }
        if (file.stars) return null;
        for (const target of this.starred(file)) {
            const value = this.exported(evaluator, target, name, seen);
            if (value) return value;
        }
        return null;
    }

    /** What a name stands for that its file does not define. */
    free(evaluator, file, name) {
        const imported = file.imports.get(name);
        if (imported) return this.imported(evaluator, file, imported);
        const root = file.language.rootModule?.(name);
        return this.visible(evaluator, file, name) ?? this.fromStars(evaluator, file, name) ?? (root ? this.module(evaluator, file, root) : OUTSIDE);
    }

    /** The file that `crate` or `super` names: the one that a chain of `mod` leads from, or the one above. */
    around(file, specifier) {
        if (!file.language.isModuleTree || !/^(?:crate|(?:super::)*super)$/.test(specifier)) return null;
        this.above ??= this.modulesAbove();
        let steps = specifier === "crate" ? Infinity : specifier.split("::").length;
        for (const seen = new Set(); steps > 0 && this.above.has(file) && !seen.has(file); steps--) {
            seen.add(file);
            file = this.above.get(file);
        }
        return steps === 0 || steps === Infinity ? file : null;
    }

    modulesAbove() {
        const above = new Map();
        for (const file of this.files.values()) {
            for (const { alias } of file.language.isModuleTree ? Object.values(file.defs) : []) {
                const target = file.terms[alias]?.[0] === "module" ? this.target(file, file.terms[alias][1]) : null;
                if (target && target !== file && !above.has(target)) above.set(target, file);
            }
        }
        return above;
    }

    /** A file as a value. With `isDefault`, what it exports as a whole, if anything. */
    module(evaluator, file, specifier, isDefault, seen) {
        const around = this.around(file, specifier);
        if (around) return { node: this.node(around.path) };
        const path = resolveImportTargetForFile(specifier, file.path, this.resolution, this.options), target = this.files.get(path);
        if (isComponent(path)) return { node: this.node(path) };
        if (!target) return OUTSIDE;
        return (isDefault && this.exported(evaluator, target, "default", seen)) || { node: this.node(path) };
    }

    imported(evaluator, file, { specifier, name, isNamespace, isDefault }, seen) {
        if (isNamespace || isDefault) return this.module(evaluator, file, specifier, isDefault, seen);
        const target = this.target(file, specifier);
        const value = target && this.exported(evaluator, target, name, seen);
        return value ?? this.submodule(file, specifier, name) ?? (target ? null : OUTSIDE);
    }

    submodule(file, specifier, name) {
        const inside = file.language.submodule?.(specifier, name), target = inside && this.target(file, inside);
        return target ? { node: this.node(target.path) } : null;
    }

    explicitExport(evaluator, file, name, seen) {
        const term = file.defs[""]?.exports?.[name];
        if (term !== undefined) return evaluator.evaluate(file, term);
        for (const { specifier, exportedName, localName, star, isDefault } of this.resolution.reexportsByFile.get(file.path) ?? []) {
            if (exportedName === name) return this.imported(evaluator, file, { specifier, name: localName, isNamespace: star, isDefault }, seen);
        }
        const node = this.node(`${file.path}#${name}`);
        return node ? { node } : name === "default" ? null : evaluator.field(file, "", name) ?? this.fromStars(evaluator, file, name, seen);
    }

    /** What `name` is when another file reads it from `file`. */
    exported(evaluator, file, name, seen = new Set()) {
        const key = `${file.path}#${name}`;
        if (seen.has(key)) return null;
        seen.add(key);
        if (file.language.hasExports) return this.explicitExport(evaluator, file, name, seen);
        const node = this.node(key);
        if (node?.kind === "module") return { node, called: () => evaluator.field(file, "", name) };
        if (node) return { node };
        const variable = evaluator.field(file, "", name);
        if (variable) return variable;
        const imported = file.imports.get(name);
        return (imported && this.imported(evaluator, file, imported, seen)) ?? this.visible(evaluator, file, name)
            ?? this.fromStars(evaluator, file, name, seen) ?? this.submodule(file, ".", name);
    }
}

/** `emit(source, target, relation, confidence, isTypeOnly, line)` gets each link. */
export function linkUses(records, resolution, options, { emit, guess }) {
    const repository = new Repository(records, resolution, options), evaluator = new Evaluator(repository);
    repository.readImplementations(evaluator);
    const subtypes = new Subtypes(repository, evaluator);

    /** The parents come first in `uses`, so a call of a parent such as `Base()` adds nothing to them. */
    function link(value, { path, source, flags, line, name, parents }) {
        const node = value?.isInstance ? null : value?.node, isCall = Boolean(flags & USE.CALL), isType = Boolean(flags & USE.TYPE);
        if (flags & (USE.EXTENDS | USE.IMPLEMENTS)) {
            if (!node || node.id === source) return;
            parents.add(node.id);
            emit(source, node.id, flags & USE.EXTENDS ? "extends" : "implements", "extracted", false, line);
        } else if (node) {
            if ((node.kind === "file" && !isComponent(node.path)) || (!isCall && node.id === source) || parents.has(node.id)) return;
            for (const { id } of value.receiver ? repository.implementations(node) : [node]) emit(source, id, isCall ? "calls" : "references", "extracted", isType, line);
            if (!isCall || !value.receiver || value.receiver.isExact || value.receiver.skipsOwn) return;
            for (const { id } of subtypes.overrides(value, path)) emit(source, id, "calls", "interface_dispatch", isType, line);
        } else if (!value && isCall && flags & USE.MEMBER) {
            const guessed = guess(name, path, source);
            if (guessed) emit(source, guessed.id, "calls", "inferred", isType, line);
        }
    }

    for (const { file: path } of records) {
        const file = repository.file(path);
        for (const [suffix, uses] of Object.entries(file.uses)) {
            const source = suffix ? `${path}#${suffix}` : path, parents = new Set();
            for (let i = 0; i < uses.length; i += 3) {
                const [line, flags, term] = uses.slice(i, i + 3), value = evaluator.valueOf(file, term);
                for (const one of value?.anyOf ?? [(flags & USE.CALL && value?.called?.()) || value]) link(one, { path, source, flags, line, name: file.terms[term][2], parents });
            }
        }
    }
}
