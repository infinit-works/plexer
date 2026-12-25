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
        for (const record of records) {
            this.files.set(record.file, {
                ...record.types, path: record.file, language: TYPE_LANGUAGES[record.lang],
                imports: new Map(Object.entries(record.types.imports)), values: [], depths: [],
            });
        }
    }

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
    visible(file, name) {
        const { isVisible } = file.language;
        if (!isVisible) return null;
        const node = this.named(name).find(({ id, path }) => path !== file.path && id === `${path}#${name}` && reachable(file.path, path) && isVisible(file.path, path));
        return node ? { node } : null;
    }

    /** The files whose names a file has without listing them, as with `from app import *`. */
    starred(file) {
        const reexports = this.resolution.reexportsByFile.get(file.path) ?? [];
        return reexports.filter((r) => r.star && !r.exportedName).map((r) => this.target(file, r.specifier)).filter(Boolean);
    }

    fromStars(evaluator, file, name, seen) {
        for (const target of this.starred(file)) {
            const value = this.exported(evaluator, target, name, seen);
            if (value) return value;
        }
        return null;
    }

    /** What a name stands for that its file does not define. */
    free(evaluator, file, name) {
        const imported = file.imports.get(name);
        return imported ? this.imported(evaluator, file, imported) : this.visible(file, name) ?? this.fromStars(evaluator, file, name) ?? OUTSIDE;
    }

    /** A file as a value. With `isDefault`, what it exports as a whole, if anything. */
    module(evaluator, file, specifier, isDefault, seen) {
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
        if (node) return { node };
        const variable = evaluator.field(file, "", name);
        if (variable) return variable;
        const imported = file.imports.get(name);
        return (imported && this.imported(evaluator, file, imported, seen)) ?? this.visible(file, name)
            ?? this.fromStars(evaluator, file, name, seen) ?? this.submodule(file, ".", name);
    }
}

/** `emit(source, target, relation, confidence, isTypeOnly, line)` gets each link. */
export function linkUses(records, resolution, options, { emit, guess }) {
    const repository = new Repository(records, resolution, options), evaluator = new Evaluator(repository), subtypes = new Subtypes(repository, evaluator);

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
                for (const one of value?.anyOf ?? [value]) link(one, { path, source, flags, line, name: file.terms[term][2], parents });
            }
        }
    }
}
