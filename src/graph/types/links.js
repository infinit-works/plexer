/** Turns the uses that `collect.js` recorded into links between definitions. */
import { reachable } from "../languages.js";
import { USE } from "./collect.js";
import { CLASS_KINDS, Evaluator, OUTSIDE } from "./evaluate.js";
import { Subtypes } from "./subtypes.js";
import { TYPE_LANGUAGES } from "./languages.js";
import { resolveImportTargetForFile } from "../resolve/imports.js";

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

    imported(evaluator, file, { specifier, name, isNamespace }, seen) {
        const target = this.target(file, specifier);
        if (isNamespace) return target ? { node: this.node(target.path) } : OUTSIDE;
        const value = target && this.exported(evaluator, target, name, seen);
        return value ?? this.submodule(file, specifier, name) ?? (target ? null : OUTSIDE);
    }

    submodule(file, specifier, name) {
        const inside = file.language.submodule?.(specifier, name), target = inside && this.target(file, inside);
        return target ? { node: this.node(target.path) } : null;
    }

    /** What `name` is when another file reads it from `file`. */
    exported(evaluator, file, name, seen = new Set()) {
        const key = `${file.path}#${name}`;
        if (seen.has(key)) return null;
        seen.add(key);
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
    for (const { file: path } of records) {
        const file = repository.file(path);
        for (const [suffix, uses] of Object.entries(file.uses)) {
            const source = suffix ? `${path}#${suffix}` : path, parents = new Set();
            for (let i = 0; i < uses.length; i += 3) {
                const line = uses[i], flags = uses[i + 1], term = uses[i + 2];
                const isCall = Boolean(flags & USE.CALL), isType = Boolean(flags & USE.TYPE);
                const value = evaluator.valueOf(file, term), node = value?.isInstance ? null : value?.node;
                if (flags & (USE.EXTENDS | USE.IMPLEMENTS)) {
                    if (!node || node.id === source) continue;
                    parents.add(node.id);
                    emit(source, node.id, flags & USE.EXTENDS ? "extends" : "implements", "extracted", false, line);
                } else if (node) {
                    if (node.kind === "file" || (!isCall && node.id === source) || parents.has(node.id)) continue;
                    emit(source, node.id, isCall ? "calls" : "references", "extracted", isType, line);
                    if (!isCall || !value.receiver || value.receiver.isExact || value.receiver.skipsOwn) continue;
                    for (const { id } of subtypes.overrides(value, path)) emit(source, id, "calls", "interface_dispatch", isType, line);
                } else if (!value && isCall && flags & USE.MEMBER) {
                    const guessed = guess(file.terms[term][2], path, source);
                    if (guessed) emit(source, guessed.id, "calls", "inferred", isType, line);
                }
            }
        }
    }
}
