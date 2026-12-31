/** Turns the uses that `collect.js` recorded into links between definitions. */
import { posix } from "node:path";
import { containerLangOf, reachable } from "../../util/languages.js";
import { ARGUMENTS_SHIFT, USE } from "./collect.js";
import {
    Evaluator,
    FUNCTION_KINDS,
    HOLDER_KINDS,
    isClass,
    isExportedModuleValue,
    OUTSIDE,
    own,
    withValueNode,
} from "./evaluate.js";
import { guessed, outside } from "./outside.js";
import { Subtypes } from "./subtypes.js";
import { WHOLE } from "./terms.js";
import { TYPE_LANGUAGES } from "./languages.js";
import { resolveImportTargetForFile } from "../resolve/imports.js";
import { ensureMapSet, isCompoundIdentifierName } from "../../util/id.js";
import { isTestPath, pushMap } from "../../util/paths.js";

/** Whether a resolved export matches the requested type vs value namespace (for languages with `typeNames`). */
const matchesSpace = (value, isType) =>
    isType
        ? Boolean(value?.node && !value.isInstance && isClass(value.node))
        : Boolean(
              value?.valueNode ||
                  value?.isInstance ||
                  (value?.node && !/^(?:interface|type|module)$/.test(value.node.kind)),
          );

/** A Vue, Svelte or Astro file is itself the thing that others use. */
const isComponent = (path) => Boolean(containerLangOf(path));

/** Whether an extension of an outside type is for one with these type arguments, as far as known. */
function isFor(extension, args) {
    return !extension.args?.some((asked, i) => asked?.node && args?.[i]?.node && asked.node !== args[i].node);
}

/** How much of its folder a path has in common with another one. */
function sharedFolder(path, other) {
    let i = 0;
    while (i < path.length && path[i] === other[i]) i++;
    return path.lastIndexOf("/", i);
}

/**
 * The definitions of the file that belongs to a declaration: `src/store.c` for `include/store.h`. Several can be for
 * one platform each.
 */
function closestTo({ path }, nodes) {
    const stem = (of) => posix.basename(of, posix.extname(of));
    const rank = (of) =>
        [isTestPath(of) === isTestPath(path), stem(of) === stem(path), sharedFolder(path, of)].map(Number);
    const compare = (one, other) => {
        const [a, b] = [rank(one.path), rank(other.path)],
            i = a.findIndex((value, at) => value !== b[at]);
        return i < 0 ? 0 : a[i] - b[i];
    };
    const best = nodes.reduce((one, other) => (compare(other, one) > 0 ? other : one));
    return nodes.filter((node) => compare(node, best) === 0);
}

/** Whether the lines of a definition are among those of another one in its file. */
function isWithin(node, other) {
    const [[start, end], [from, to]] = [node, other].map(({ span }) => span.match(/\d+/g).map(Number));
    return from <= start && end <= to;
}

/** The definitions of the repository and what each file says about them. */
class Repository {
    constructor(records, resolution, options) {
        this.resolution = resolution;
        this.options = options;
        this.files = new Map();
        this.parentsOf = new Map();
        this.spaces = new Set();
        this.byFullName = new Map();
        this.fullNames = new Map();
        this.partsOf = new Map();
        this.replacedBy = new Map();
        this.main = new Map();
        this.methodsOf = new Map();
        this.variables = new Map();
        this.facades = new Map();
        this.additions = null;
        this.outsideExtensions = new Map();
        this.conforming = new Map();
        for (const record of records) {
            this.files.set(record.file, {
                ...record.types,
                path: record.file,
                lang: record.lang,
                language: TYPE_LANGUAGES[record.lang],
                imports: new Map(Object.entries(record.types.imports)),
                values: [],
                depths: [],
            });
        }
        for (const language of new Set([...this.files.values()].map((file) => file.language))) {
            language.prepareRepository?.(this);
            const files = [...this.files.values()].filter((file) => file.language === language),
                spaces = language.spacesOf?.(
                    files.map(({ path }) => path),
                    options,
                );
            for (const file of spaces ? files : []) file.namespace = spaces.get(file.path);
        }
        this.nameImports();
        this.readNamespaces();
        this.joinAugmentations();
        for (const isInside of [false, true]) this.joinExtensions(isInside);
        this.readSharedNames();
    }

    nameImports() {
        this.goPackageFiles = new Map();
        const names = new Map();
        for (const file of this.files.values()) {
            const { path, packageName } = file;
            if (!packageName || packageName === "main" || packageName.endsWith("_test")) continue;
            const dir = posix.dirname(path);
            if (!this.goPackageFiles.has(dir)) this.goPackageFiles.set(dir, file);
            names.set(dir, packageName);
        }
        for (const file of this.files.values()) {
            for (const [name, imported] of file.language.packageName ? [...file.imports] : []) {
                const target = name === imported.specifier ? this.target(file, name) : null;
                if (target) file.imports.set(names.get(posix.dirname(target.path)), imported);
            }
        }
    }

    canonicalPackageFile(target) {
        if (!target?.language.packageName) return target;
        if (target.packageName && target.packageName !== "main" && !target.packageName.endsWith("_test")) return target;
        return this.goPackageFiles?.get(posix.dirname(target.path)) ?? target;
    }

    readSharedNames() {
        for (const file of this.files.values()) {
            for (const [generic, methods] of Object.entries(file.methods ?? {})) {
                for (const [suffix, of] of methods)
                    pushMap(this.methodsOf, generic, { node: this.node(`${file.path}#${suffix}`), file, of });
            }
            for (const name of file.language.sharesVariables || file.language.headers
                ? Object.keys(file.defs[""]?.fields ?? {})
                : [])
                pushMap(this.variables, name, file);
        }
    }

    /** The methods that a function has anywhere in the repository, as far as a file sees them. */
    methods(file, generic) {
        return (this.methodsOf.get(generic) ?? []).filter(({ node }) => this.sees(file, node.path));
    }

    readNamespaces() {
        const addSpace = (space) => {
            for (let name = space; name; name = name.slice(0, Math.max(0, name.lastIndexOf("."))))
                this.spaces.add(name);
        };
        for (const { path, namespace, namespaces = {}, names = {}, language } of this.files.values()) {
            for (const [name, suffix] of Object.entries(names))
                pushMap(this.byFullName, name, this.node(`${path}#${suffix}`));
            addSpace(namespace);
            if (language.facadeOf)
                this.facades.set([namespace, language.facadeOf(path)].filter(Boolean).join("."), path);
            for (const [own, suffixes] of Object.entries(namespaces)) {
                const space = language.spacesOf ? namespace : own;
                addSpace(space);
                for (const suffix of suffixes) {
                    const node = this.node(`${path}#${suffix}`),
                        name = [space, suffix.replace(/~\d+$/, "")].filter(Boolean).join(".");
                    if (node) pushMap(this.byFullName, name, node);
                    if (node && language.countsTypes) this.fullNames.set(node, name);
                }
            }
        }
        for (const nodes of this.byFullName.values()) if (nodes.length > 1) this.readReplaced(nodes);
        this.readParts();
    }

    /**
     * Of several definitions of a name in files that are loaded one after the other, the last one counts for all of
     * them.
     */
    readReplaced(nodes) {
        const { isLoadedWith } = this.file(nodes[0].path).language;
        for (const node of isLoadedWith ? nodes : []) {
            const last = nodes
                .filter(({ path }) => isLoadedWith(node.path, path))
                .reduce((best, one) => (one.path < best.path ? best : one), node);
            if (last.path !== node.path) this.replacedBy.set(node, last);
        }
    }

    /**
     * Finds the parts of types and functions, also of those inside other types. Where the code does not mark them as
     * parts, two tests can define the same name for themselves.
     */
    readParts() {
        const byFullName = new Map();
        for (const { path, defs, namespace, namespaces = {}, language } of this.files.values()) {
            const spaceOf = (suffix) =>
                Object.keys(namespaces).find((space) => namespaces[space].includes(suffix.split(".")[0])) ?? namespace;
            for (const [suffix, { isPart, typeParams }] of Object.entries(defs)) {
                const node = isPart ? this.node(`${path}#${suffix}`) : null,
                    size = language.countsTypes && typeParams ? `<${typeParams.length}>` : "";
                if (node)
                    pushMap(
                        byFullName,
                        [spaceOf(suffix), suffix.replace(/~\d+$/, "")].filter(Boolean).join(".") + size,
                        node,
                    );
            }
        }
        for (const [name, all] of byFullName) {
            const isMarked = this.file(all[0].path).language.hasParts !== true,
                inProduct = all.filter(({ path }) => isMarked || !isTestPath(path));
            for (const parts of inProduct.length ? [inProduct] : Map.groupBy(all, ({ path }) => path).values())
                if (parts.length > 1) for (const node of parts) this.partsOf.set(node, parts);
            for (const node of all) if (!this.fullNames.has(node)) this.fullNames.set(node, name);
        }
    }

    /**
     * The definitions whose ids end with a name. A member can also be one of these when `named` knows it by a longer
     * name.
     */
    ending(name) {
        this.byLastName ??= Map.groupBy(this.nodes(), ({ id, path }) =>
            id.slice(Math.max(path.length, id.lastIndexOf(".")) + 1).replace(/~\d+$/, ""),
        );
        return this.byLastName.get(name) ?? [];
    }

    /**
     * Whether anything in the repository defines a member with this name, and whether anything has a value of that
     * name. Most names are neither.
     */
    namesOfMembers(name) {
        this.stored ??= new Set(
            [...this.files.values()].flatMap(({ defs }) =>
                Object.values(defs).flatMap(({ fields }) => (fields ? Object.keys(fields) : [])),
            ),
        );
        this.lastNames ??= new Set([...this.byFullName.keys()].map((path) => path.slice(path.lastIndexOf(".") + 1)));
        return {
            isDefined: this.ending(name).length > 0 || this.lastNames.has(name) || name.includes("."),
            isStored: this.stored.has(name),
        };
    }

    /** What a definition is inside of, as its id says it. */
    container(node) {
        const around = this.node(node.id.slice(0, node.id.lastIndexOf(".")));
        // `exports.User = User` has the name of `function User() {}` too.
        const maker =
            HOLDER_KINDS.has(around?.kind) &&
            !isWithin(node, around) &&
            this.variants(around).find(({ kind }) => !HOLDER_KINDS.has(kind));
        return around ? this.whole(maker || around) : null;
    }

    /**
     * Extensions become parts of their type, those of types inside other types last: such a type can itself be in an
     * extension.
     */
    joinExtensions(isInside) {
        const evaluator = new Evaluator(this);
        for (const file of this.files.values()) {
            for (const [suffix, { alias }] of file.language.extension ? Object.entries(file.defs) : []) {
                const node = this.node(`${file.path}#${suffix}`);
                if (
                    node?.kind !== file.language.extension ||
                    alias === undefined ||
                    (file.terms[alias][0] === "get") !== isInside
                )
                    continue;
                const type = evaluator.unaliased(evaluator.evaluate(file, alias));
                if (type?.node) this.join(type.node, node);
                else if (type?.name) {
                    const addition = { node, type: type.name, args: type.args };
                    this.outsideExtensions.set(node, addition);
                    if (file.defs[suffix].parents) pushMap(this.conforming, type.name, addition);
                }
            }
        }
    }

    join(type, node) {
        const parts = this.partsOf.get(type) ?? [type];
        parts.push(node);
        this.main.set(parts, [type]);
        this.partsOf.set(type, parts);
        this.partsOf.set(node, parts);
    }

    /** Merges TS `declare module '<spec>' { interface X ... }` augmentations into the target module's interface parts. */
    joinAugmentations() {
        for (const file of this.files.values()) {
            for (const [suffix, { augments }] of Object.entries(file.defs)) {
                if (!augments) continue;
                const [specifier, targetName] = augments;
                const augNode = this.node(`${file.path}#${suffix}`);
                const targetFile = this.target(file, specifier);
                if (!augNode || !targetFile) continue;
                if (isTestPath(file.path) && !isTestPath(targetFile.path)) continue;
                const targetNode = this.variants(this.node(`${targetFile.path}#${targetName}`)).find(isClass);
                if (!targetNode || targetNode === augNode) continue;
                const existing = this.partsOf.get(targetNode) ?? [targetNode];
                const merged = existing.includes(augNode) ? existing : [...existing, augNode];
                for (const part of merged) this.partsOf.set(part, merged);
            }
        }
    }

    /** The definitions with the name of one that is not inside of a class, in the same namespace. */
    inSameSpace({ id, path }) {
        const suffix = id.slice(path.length + 1),
            [space] =
                Object.entries(this.file(path).namespaces ?? {}).find(([, suffixes]) => suffixes.includes(suffix)) ??
                [];
        return this.byFullName.get([space, suffix.replace(/~\d+$/, "")].filter(Boolean).join("."));
    }

    /** The definitions with the same full name, or with the same name in the same place. */
    alike(node) {
        return this.byFullName.get(this.fullNames.get(node)) ?? this.variants(node);
    }

    /** All definitions of a type or function that is written in several places. */
    parts(node) {
        return this.partsOf.get(node) ?? [node];
    }

    /**
     * The parts that have members of their own, where every class with the same name is a part. The others only put
     * something else inside it.
     */
    mainParts(node) {
        const parts = this.parts(node);
        if (parts.length < 2 || (this.file(node.path).language.hasParts !== true && !this.main.has(parts)))
            return parts;
        if (!this.main.has(parts)) {
            const main = parts.filter(({ id, path }) =>
                this.nodes(path).some((other) => other.id.startsWith(`${id.replace(/~\d+$/, "")}.`)),
            );
            this.main.set(parts, main.length ? main : parts.slice(0, 1));
        }
        return this.main.get(parts);
    }

    /** The types inside another one whose ids do not say so. */
    nested(owner, name) {
        const inside = this.byFullName.get(`${this.fullNames.get(owner)}.${name}`) ?? [];
        return [...new Set(inside.map((node) => this.whole(node)))];
    }

    /** The one of them that stands for all. */
    whole(node) {
        return this.replacedBy.get(node) ?? this.parts(node)[0];
    }

    /** What a full name such as `com.acme.User` means in a file. */
    global(evaluator, file, path) {
        const known = this.inSpace(evaluator, file, "", path);
        if (known) return known;
        const names = path.split(".");
        let at = names.length;
        while (at > 0 && !this.spaces.has(names.slice(0, at).join("."))) at--;
        const space = names.slice(0, at).join(".");
        if (at === names.length) return { space, file };
        // A library can share the start of its name with the repository: `com.google`.
        const first = this.inSpace(evaluator, file, space, names[at]) ?? outside(names.at(-1));
        return names
            .slice(at + 1)
            .reduce((value, name) => evaluator.each(value, (one) => evaluator.member(one, name)), first);
    }

    /** A definition of a namespace, or a namespace inside it. */
    inSpace(evaluator, file, space, name, isType) {
        const path = space ? `${space}.${name}` : name,
            all = file.language.openTypes?.has(path) ? [] : (this.byFullName.get(path) ?? []);
        if (file.language.headers) return this.inHeaders(evaluator, file, path, all, isType);
        const node = this.closest(file, all);
        if (!node)
            return this.spaces.has(path)
                ? { space: path, file }
                : this.facades.has(path)
                  ? { node: this.node(this.facades.get(path)) }
                  : null;
        // In Kotlin, a function can have the name of the interface that it returns, and overloads can be in several
        // files.
        const maker = node.kind === "interface" && all.find(({ kind }) => kind === "function");
        return {
            node: this.whole(node),
            ...(maker ? { called: () => ({ node: maker }) } : all.length > 1 ? { others: all } : {}),
        };
    }

    /** The same in a language where a file only sees what it includes. */
    inHeaders(evaluator, file, path, nodes, isType) {
        const found = this.declared(evaluator, file, nodes, isType);
        // A namespace that several files add to has no definition of its own.
        if (this.spaces.has(path)) return { ...(nodes.length === 1 ? found : null), space: path, file };
        const variable = found ? null : this.variables.get(path)?.find((one) => this.includes(file, one.path));
        return found ?? (variable ? evaluator.field(variable, "", path) : null);
    }

    /** Whether other files can mean a definition by its name, also without seeing it. */
    isShared({ path, exported, declaration }) {
        return !declaration && (exported || this.file(path)?.language.headers?.test(path));
    }

    /** What `space::name` means. A namespace can also have names from outside the repository. */
    fromSpace(evaluator, { file, space }, name) {
        const found = this.inSpace(evaluator, file, space, name);
        return (
            found ??
            (file.language.headers
                ? (this.unseen(file, this.byFullName.get(space ? `${space}.${name}` : name)) ?? outside(name))
                : null)
        );
    }

    /** The files that a file includes, directly or through others, and the names of headers from outside. */
    includesOf(file) {
        if (!file.included) {
            const paths = new Set([file.path]),
                outside = new Set();
            for (const from of paths) {
                for (const specifier of this.file(from).includes ?? []) {
                    const name = specifier.slice(1, -1).trim(),
                        target = this.target(this.file(from), name);
                    if (target) paths.add(target.path);
                    else if (specifier.startsWith("<")) outside.add(posix.basename(name, posix.extname(name)));
                }
            }
            file.included = { paths, outside };
        }
        return file.included;
    }

    includes(file, path) {
        return this.includesOf(file).paths.has(path);
    }

    /**
     * What a name means in a file with includes: a definition that the file sees, or the one that a declaration it sees
     * stands for.
     */
    declared(evaluator, file, nodes, isType) {
        const seen = nodes.filter((node) => this.includes(file, node.path)),
            fitting = seen.filter((node) => isClass(node) === Boolean(isType));
        const found = fitting.length ? fitting : seen,
            bodies = found.filter((node) => !node.declaration),
            all = [...bodies];
        for (const node of found) {
            if (!node.declaration || evaluator.choice.declares(node, bodies)) continue;
            const canBe = (other) => !seen.includes(other) && this.isShared(other) && reachable(file.path, other.path);
            const others = nodes.filter(
                (other) => canBe(other) && isClass(other) === isClass(node) && evaluator.choice.declares(node, [other]),
            );
            all.push(...(others.length ? closestTo(node, others) : [node]));
        }
        const isFunction = ({ kind }) => FUNCTION_KINDS.has(kind),
            node = all.find(({ path }) => path === file.path) ?? all.find(isFunction) ?? all[0];
        if (!node) return null;
        // Several headers can repeat a type or a macro, but in one file each is for another `#if`.
        return { node, overloads: [...new Set(isFunction(node) ? all : all.filter(({ path }) => path === node.path))] };
    }

    /** What a file can only mean although it sees no declaration, such as a type that it declares without a body. */
    unseen(file, nodes = []) {
        const found = nodes.filter((node) => this.isShared(node) && reachable(file.path, node.path));
        return new Set(found.map(({ path }) => path)).size === 1
            ? { node: found[0], overloads: found, isInferred: true, isUnseen: true }
            : null;
    }

    /**
     * The same for a bare name. The names of the C library are single words, or start like their header:
     * `pthread_create`.
     */
    unseenName(file, name, isType, spaces) {
        if (!isType)
            return isCompoundIdentifierName(name) && !this.includesOf(file).outside.has(name.split("_")[0])
                ? this.unseen(
                      file,
                      this.named(name).filter((node) => node.kind === "function"),
                  )
                : null;
        const known = spaces
            .map((space) => this.byFullName.get(space ? `${space}.${name}` : name)?.filter(isClass))
            .filter((nodes) => nodes?.length);
        const found = known.map((nodes) => this.unseen(file, nodes)).find(Boolean);
        return found ? { ...found, isGuess: known.length > 1 } : null; // Each namespace around the code can have one.
    }

    /** Whether a file sees the names of another without an import. */
    sees({ path: from, language: { isVisible, runsAlone } }, to) {
        return from === to || (reachable(from, to) && !runsAlone?.(to) && (!isVisible || isVisible(from, to, this)));
    }

    /** Of several definitions with one full name, that of the same file or else the nearest directory. */
    closest(file, nodes) {
        const seen = nodes.filter(({ path }) => this.sees(file, path));
        if (seen.length < 2) return seen[0] ?? null;
        const shared = ({ path }) => (path === file.path ? Infinity : sharedFolder(path, file.path));
        return seen.reduce((best, node) => (shared(node) > shared(best) ? node : best));
    }

    /**
     * A function that the repository adds to an outside type, as with `fun String.slug()` in Kotlin or `class String`
     * in Ruby. One for another outside type can be meant too: a `List` is an `Iterable`. That is null, for unknown.
     */
    extension(evaluator, receiver, name, file) {
        const { name: type } = receiver,
            extended = this.outsideExtensions.size ? this.extended(evaluator, receiver, name, file) : undefined;
        if (extended !== undefined) return extended;
        const all =
            receiver.isInstance === false
                ? []
                : // `string.Join` has no receiver.
                  this.named(name).filter((node) => evaluator.homeType(node)?.isOutside && !evaluator.isStatic(node));
        const isKnown = type && (!receiver.from || receiver.isResult || receiver.args),
            overloads = isKnown ? all.filter((one) => evaluator.choice.takesReceiver(one, receiver)) : [];
        if (overloads.length)
            return {
                ...evaluator.with({ node: overloads[0], overloads }, evaluator.typesOfReceiver(overloads[0], receiver)),
                isAdded: true,
            };
        const [reopened] =
            (type && this.byFullName.get(type)?.filter(({ path }) => this.file(path).language.openTypes?.has(type))) ||
            [];
        return (
            (reopened && evaluator.memberOfClass({ node: this.whole(reopened), isInstance: true }, name)) ||
            (all.length && !(isKnown && own(file?.language.outsideTypes, type)) ? null : undefined)
        );
    }

    /**
     * The same for `extension String { … }`, which can also add to what is outside, but for some type arguments only. A
     * type can have an unknown parent with this member, as `UIButton` can after `extension UIView`. That is a guess if
     * only one has it, and else null.
     */
    extended(evaluator, receiver, name, file) {
        const { name: type, args, isInstance } = receiver;
        const known = file?.language.extension && file.language.outsideTypes,
            parents = own(known, type),
            types = [type, ...(parents ?? [])];
        const found = new Map(),
            all = this.extensionsWith(evaluator, name);
        const add = (one, more) => {
            const { node, owner } =
                ((isInstance ?? true) ? evaluator.definitionOf({ node: one.node, isInstance: true }, name) : null) ??
                evaluator.definitionOf({ node: one.node, isInstance: false }, name) ??
                {};
            if (node)
                found.set(node, {
                    node,
                    owner: { ...owner, ...(owner.node === one.node ? { args } : {}), isFor: receiver },
                    ...more,
                });
        };
        for (const one of [...new Set([...all, ...types.flatMap((of) => this.conforming.get(of) ?? [])])].filter(
            (one) => types.includes(one.type) && isFor(one, args),
        ))
            add(one);
        const isPossible = known && !parents && all.some((one) => one.type !== type && !own(known, one.type));
        if (!found.size && isPossible && all.length === 1) add(all[0], { isInferred: true });
        if (found.size) return found.get(file ? this.closest(file, [...found.keys()]) : [...found.keys()][0]) ?? null;
        return isPossible && type ? null : undefined;
    }

    /** The extensions that give parents to a type from outside. */
    conformances({ name, args }) {
        return (this.conforming.get(name) ?? []).filter((one) => isFor(one, args));
    }

    /** The extensions of outside types that have a member with this name. */
    extensionsWith(evaluator, name) {
        return [...evaluator.withHome(name).keys()].map((node) => this.outsideExtensions.get(node)).filter(Boolean);
    }

    /** The functions that are called on their first argument, as in C#. */
    receiving() {
        return [...this.files.values()].flatMap(({ path, defs }) =>
            Object.keys(defs)
                .filter((suffix) => defs[suffix].takesReceiver)
                .map((suffix) => this.node(`${path}#${suffix}`)),
        );
    }

    /**
     * Whether a function is written outside the type that it adds a member to. Its id can still look like that of a
     * member.
     */
    isAddition(node) {
        return this.file(node.path).defs[node.id.slice(node.path.length + 1)]?.extends !== undefined;
    }

    /**
     * The functions of the repository that add a member to a type, by name, with the namespace or object that they are
     * in.
     */
    additionsNamed(name) {
        if (!this.additions) {
            this.additions = new Map();
            for (const { path, defs, namespace, language } of this.files.values()) {
                if (!language.hasExtensions) continue;
                for (const [suffix, { extends: type }] of Object.entries(defs)) {
                    const node = type === undefined ? null : this.node(`${path}#${suffix}`),
                        home = [namespace, ...suffix.split(".").slice(0, -2)].join(".");
                    if (node) pushMap(this.additions, node.name, { node, home });
                }
            }
        }
        return this.additions.get(name) ?? [];
    }

    /**
     * A function that a file sees as a member of a value, for its own type or else the nearest parent. An unknown
     * outside type can have its own member instead of one for `Any`, and a value of it likely has the type that the
     * only one is for. When there are several, the result can still be known. Null means unknown.
     */
    added(evaluator, file, value, name) {
        const imported = file.imports.get(name),
            starred = (file.stars ?? []).map((star) => file.terms[star][1]);
        const all = this.additionsNamed(imported?.name ?? name),
            isImported = ({ node, home }) => imported?.specifier === `${home}.${node.name}`;
        const isFromOutside = imported && !all.some(isImported);
        const isSeen = (one) => {
            if (one.node.path === file.path) return true;
            const isInScope =
                isImported(one) || (!isFromOutside && (one.home === file.namespace || starred.includes(one.home)));
            return isInScope && !evaluator.facts(one.node).isPrivate && reachable(file.path, one.node.path);
        };
        const seen = all.filter(isSeen).map(({ node }) => node);
        if (!seen.length) return undefined;
        const types = evaluator.lineage(value),
            { outsideTypes } = file.language,
            distances = new Map(seen.map((node) => [node, evaluator.distance(types, node)]));
        const least = Math.min(...distances.values()),
            nearest = seen.filter((node) => distances.get(node) === least);
        const isOpen = types.some((type) => type.isOutside && !own(outsideTypes, type.name));
        if (least < Infinity)
            return guessed(
                evaluator.extending(value, this.closest(file, nearest), nearest),
                isOpen && least === types.length,
            );
        if (!isOpen) return undefined;
        const possible = seen.filter((node) => evaluator.extendedType(node)?.isOutside),
            node = this.closest(file, possible);
        if (node && new Set(possible.map((one) => evaluator.extendedType(one).name)).size === 1)
            return { node, others: possible, isInferred: true };
        const results = possible.map((one) => evaluator.result({ node: one })),
            [first] = results;
        return first?.node && results.every((one) => one?.node === first.node)
            ? { isOutside: true, result: first }
            : null;
    }

    /** Targets of an external implementation: either the concrete type or each trait bound in a blanket impl. */
    implementationTargets(target, parentVal) {
        if (target?.node) return [target.node];
        if (target?.param === undefined || !target.bound) return [];
        return (target.bound.anyOf ?? [target.bound])
            .map((b) => b?.node)
            .filter((n) => n && (n.kind === "interface" || n.kind === "trait") && n !== parentVal.node);
    }

    /** Reads the parents that types get outside their own file, including blanket `impl<T: TraitA> TraitB for T`. */
    readImplementations(evaluator) {
        const found = [];
        for (const file of this.files.values()) {
            for (const [type, parent] of file.parents ?? []) {
                const parentVal = evaluator.evaluate(file, parent);
                if (!parentVal) continue;
                for (const node of this.implementationTargets(evaluator.evaluate(file, type), parentVal))
                    found.push([node, parentVal]);
            }
        }
        for (const [node, parent] of found) {
            const cur = this.implemented(node);
            if (!cur.some((p) => p?.node && p.node === parent.node)) this.parentsOf.set(node, [...cur, parent]);
        }
    }

    implemented(node) {
        return this.parentsOf.get(node) ?? [];
    }

    node(id) {
        return this.resolution.byId.get(id);
    }
    named(name) {
        return this.resolution.globalName.get(name) ?? [];
    }
    file(path) {
        return this.files.get(path);
    }

    /** Everything that can have a parent, such as a class or a constant of an enum with its own methods. */
    classes() {
        return this.nodes().filter(
            (node) => isClass(node) || this.file(node.path).defs[node.id.slice(node.path.length + 1)]?.parents,
        );
    }
    members(owner) {
        return this.nodes(owner.path).filter(
            (node) => node.id.startsWith(`${owner.id}.`) && !node.id.includes(".", owner.id.length + 1),
        );
    }

    /** The method of an interface that has no other, which a lambda can stand for. */
    onlyMethod(owner) {
        const methods =
            owner.kind === "interface"
                ? this.members(owner).filter((node) => node.kind === "method" && !this.isAddition(node))
                : [];
        return methods.length === 1 ? methods[0] : null;
    }

    /** The definitions with the same place and name, such as a getter and its setter. */
    variants(node) {
        if (!node) return [];
        const id = node.id.replace(/~\d+$/, ""),
            all = [this.node(id)];
        for (let i = 2, next; (next = this.node(`${id}~${i}`)); i++) all.push(next);
        return all;
    }

    /** The definitions of one file, or of all files. */
    nodes(path) {
        if (!this.byPath) {
            this.byPath = Map.groupBy(this.resolution.byId.values(), (node) => node.path);
        }
        return path ? (this.byPath.get(path) ?? []) : [...this.files.keys()].flatMap((p) => this.byPath.get(p) ?? []);
    }

    resolvePath(file, specifier) {
        if (file.language.resolveSpecifier) return file.language.resolveSpecifier(specifier, file, this);
        return resolveImportTargetForFile(specifier, file.path, this.resolution, this.options);
    }

    /** What is known about the file that an import names, or null when it is outside the repository. */
    target(file, specifier) {
        const path = this.resolvePath(file, specifier);
        return this.canonicalPackageFile(this.files.get(path) ?? null);
    }

    /** A name of another file that needs no import, as in a Go package. */
    visible(evaluator, file, name, namespace = "") {
        const { isVisible, macroName } = file.language,
            macro = macroName?.(name);
        if (macro) {
            const used = evaluator.unaliased(evaluator.field(file, namespace, macro))?.node;
            if (used && isMacro(used)) return { node: used };
            const root = ({ path }) => this.around(this.file(path), "crate"),
                own = root(file);
            const found = this.named(macro).filter((node) => this.sharedMacros(evaluator).has(node)),
                near = found.filter((node) => root(node) === own);
            return near.length === 1 ? { node: near[0] } : found.length === 1 ? { node: found[0] } : null;
        }
        if (!isVisible) return null;
        const node = this.named(name).find(
            ({ id, path }) =>
                path !== file.path &&
                id === `${path}#${name}` &&
                reachable(file.path, path) &&
                isVisible(file.path, path, this),
        );
        return node ? { node } : null;
    }

    sharedMacros(evaluator) {
        if (!this.macros) {
            const shared = [...this.files.values()].flatMap((file) =>
                (file.shared ?? []).map((term) => evaluator.unaliased(evaluator.evaluate(file, term))?.node),
            );
            this.macros = new Set(
                shared.flatMap((node) =>
                    node && this.isModule(node) ? this.nodes(node.path).filter(isMacro) : (node ?? []),
                ),
            );
        }
        return this.macros;
    }

    /** The files whose names a file has without listing them, as with `from app import *`. */
    starred(file) {
        return this.starTargets(file).filter(Boolean);
    }

    /** The same, with null for each that is outside the repository or missing. */
    starTargets(file) {
        const reexports = this.resolution.reexportsByFile.get(file.path) ?? [];
        return reexports.filter((r) => r.star && !r.exportedName).map((r) => this.target(file, r.specifier));
    }

    /** The files with names for their whole directory, as after `global using Shop.Models` in C#. */
    globalStarsFor({ path, language }) {
        this.withGlobalStars ??= [...this.files.values()].filter((file) => file.globalStars);
        return this.withGlobalStars.filter(
            (file) => file.language === language && path.startsWith(file.path.slice(0, file.path.lastIndexOf("/") + 1)),
        );
    }

    fromStars(evaluator, file, name, seen = new Set(), module = "", isType) {
        const globals = this.globalStarsFor(file).flatMap((from) => from.globalStars.map((star) => [from, star])),
            stars = module ? file.defs[module]?.stars : file.stars;
        for (const [from, star] of [...(stars ?? []).map((star) => [file, star]), ...globals]) {
            const of = evaluator.unaliased(evaluator.evaluate(from, star));
            const value =
                of?.node && this.isModule(of.node)
                    ? this.inModule(evaluator, of.node, name, seen, isType)
                    : of && !of.isOutside && evaluator.member(of, name);
            if (value && (!value.isOutside || value.isField)) {
                if (of?.node?.kind === "enum" && !of.isInstance) return { ...value, enumNode: of.node };
                return value;
            }
        }
        if (stars || module) return null;
        const filterSpace = isType !== undefined && Boolean(file.language.typeNames);
        let fallback = null;
        for (const target of this.starred(file)) {
            const value = this.exported(evaluator, target, name, seen, "", isType);
            if (!value) continue;
            if (!filterSpace || matchesSpace(value, Boolean(isType))) return value;
            fallback ??= value;
        }
        return fallback;
    }

    /** A name of a namespace that is visible in `namespace`, by default that of the file. */
    fromSpaces(evaluator, file, name, isType, namespace = file.namespace) {
        for (const space of file.language.visibleSpaces(namespace, isType)) {
            const found = this.inSpace(evaluator, file, space, name, isType);
            if (found) return found;
        }
        return null;
    }

    /** A variable of another file that is no definition. */
    variable(evaluator, file, name) {
        const from = this.variables.get(name)?.find(({ path }) => this.sees(file, path));
        return from ? evaluator.field(from, "", name) : null;
    }

    /** A package of the repository, whose names are those that any of its files sees. */
    package(name) {
        const dir = this.options.packageDirs?.get(name);
        const file = dir === undefined ? null : [...this.files.values()].find(({ path }) => path.startsWith(dir));
        return file ? { space: "", file } : OUTSIDE;
    }

    /** The nearest functions in another language with this name. C can define one for each platform. */
    foreign(evaluator, file, name) {
        const found = this.named(name).filter(
            (node) => node.kind === "function" && !node.declaration && !reachable(file.path, node.path),
        );
        const steps = ({ path }) => posix.relative(file.path, path).split("/").length,
            least = Math.min(...found.map(steps)),
            nearest = found.filter((node) => steps(node) === least);
        return evaluator.anyOf(nearest.map((node) => ({ node, isInferred: nearest.length > 1 })));
    }

    /**
     * The files that can run in one environment with a file, for a language whose `source("setup.R")` runs another file
     * in place: those that lead to it, and all that these run.
     */
    runWith(path) {
        this.environments ??= new Map();
        this.runs ??= this.readRuns();
        const follow = (paths, next) => {
            const seen = new Set(paths);
            for (const one of seen) for (const other of next.get(one) ?? []) seen.add(other);
            return seen;
        };
        if (!this.environments.has(path))
            this.environments.set(path, follow(follow([path], this.runs.from), this.runs.to));
        return this.environments.get(path);
    }

    readRuns() {
        const runs = { from: new Map(), to: new Map() };
        for (const file of this.files.values()) {
            for (const [op, specifier] of (file.stars ?? []).map((star) => file.terms[star])) {
                const target = op === "module" ? this.target(file, specifier) : null;
                if (target) {
                    pushMap(runs.to, file.path, target.path);
                    pushMap(runs.from, target.path, file.path);
                }
            }
        }
        return runs;
    }

    /** What a name stands for that its file does not define. */
    free(evaluator, file, name, isType, namespace) {
        const { visibleSpaces, headers } = file.language;
        if (visibleSpaces) {
            const found =
                this.fromSpaces(evaluator, file, name, isType, namespace) ??
                (headers ? null : this.variable(evaluator, file, name)) ??
                this.fromStars(evaluator, file, name) ??
                (this.spaces.has(name) && !this.byFullName.has(name) ? { space: name, file } : null);
            return (
                found ??
                (headers ? this.unseenName(file, name, isType, visibleSpaces(namespace ?? file.namespace)) : null) ?? {
                    ...outside(name),
                    isInstance: false,
                    isType,
                }
            );
        }
        const wantType = file.language.typeNames ? Boolean(isType) : undefined;
        const imported = file.imports.get(name);
        if (imported) return this.imported(evaluator, file, imported, undefined, wantType);
        const { rootModule } = file.language,
            root = rootModule?.(name);
        return (
            this.visible(evaluator, file, name, namespace) ??
            this.fromStars(evaluator, file, name, undefined, namespace, wantType) ??
            (root ? this.module(evaluator, file, root) : rootModule ? outside(name) : OUTSIDE)
        );
    }

    /** The file that `crate` or `super` names: the one that a chain of `mod` leads from, or the one above. */
    around(file, specifier) {
        if (!file.language.isModuleTree || !/^(?:crate|(?:super::)*super)$/.test(specifier)) return null;
        this.above ??= this.modulesAbove();
        let steps = specifier === "crate" ? Infinity : specifier.split("::").length;
        const start = file;
        for (const seen = new Set(); steps > 0 && this.above.has(file) && !seen.has(file); steps--) {
            seen.add(file);
            file = this.above.get(file);
        }
        if (specifier === "crate" && file === start) return this.target(file, "crate") ?? file;
        return steps === 0 || steps === Infinity ? file : null;
    }

    /** Whether a chain of `mod` leads to a file, in a language that has one. */
    isInTree(file) {
        return Boolean(file?.language.isModuleTree) && (this.above ??= this.modulesAbove()).has(file);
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

    /** A file as a value, or what it exports by this name, if anything. */
    module(evaluator, file, specifier, name, seen, isType) {
        const around = this.around(file, specifier);
        if (around) return { node: this.node(around.path) };
        const path = this.resolvePath(file, specifier),
            target = this.canonicalPackageFile(this.files.get(path));
        if (path && isComponent(path)) return { node: this.node(path) };
        // In Python, `import app.store` makes `app` a package, also without a file for it.
        if (!target) return file.language.submodule ? { isOutside: true, package: specifier, file } : OUTSIDE;
        return (name && this.exported(evaluator, target, name, seen, "", isType)) || { node: this.node(target.path) };
    }

    imported(evaluator, file, { specifier, name, isNamespace, isDefault, others }, seen, isType) {
        if (others)
            return evaluator.anyOf(
                [...others, { specifier, name, isNamespace }].map((one) =>
                    this.imported(evaluator, file, one, seen, isType),
                ),
            );
        if (isNamespace || isDefault)
            return this.module(evaluator, file, specifier, isDefault && "default", seen, isType);
        const target = this.target(file, specifier);
        const value = target && this.exported(evaluator, target, name, seen, "", isType);
        return value ?? this.submodule(file, specifier, name) ?? (target ? null : OUTSIDE);
    }

    submodule(file, specifier, name) {
        const inside = file.language.submodule?.(specifier, name),
            target = inside && this.target(file, inside);
        if (target) return { node: this.node(target.path) };
        if (!inside || specifier !== ".") return null;
        const dir = posix.join(posix.dirname(file.path), name);
        if (!this.pySubpackageDirs) {
            this.pySubpackageDirs = new Set();
            for (const path of this.files.keys()) {
                if (!/\.pyi?$/i.test(path)) continue;
                for (let cur = posix.dirname(path); cur && cur !== "."; cur = posix.dirname(cur))
                    this.pySubpackageDirs.add(cur);
            }
        }
        return this.pySubpackageDirs.has(dir) ? { isOutside: true, package: inside, file } : null;
    }

    exportedHolder(file, name) {
        if (!name || name === WHOLE) return null;
        const node = this.node(`${file.path}#${name}`);
        if (!node) return null;
        return isExportedModuleValue(node) ? node : (this.variants(node).find(isExportedModuleValue) ?? null);
    }

    explicitExport(evaluator, file, name, seen, isType) {
        const { exports } = file.defs[""] ?? {},
            usesWhole = name === "default" && exports?.[WHOLE] !== undefined,
            term = (usesWhole ? exports[WHOLE] : undefined) ?? own(exports, name),
            filterSpace = isType !== undefined && Boolean(file.language.typeNames);
        if (term !== undefined) {
            const val = evaluator.evaluate(file, term);
            const out = filterSpace ? evaluator.sharing(file, val, Boolean(isType)) : val;
            const lostNode = !out?.node || out.isInstance || out.isResult;
            const holder =
                !isType && !usesWhole && out && !out.valueNode && lostNode ? this.exportedHolder(file, name) : null;
            const carried = holder ? withValueNode(out, holder) : out;
            return name === WHOLE && carried && this.luau?.barrelMembersByRoot?.has(file.path)
                ? { ...carried, barrelRoot: file.path }
                : carried;
        }
        const reexports = (this.resolution.reexportsByFile.get(file.path) ?? []).filter((r) => r.exportedName === name);
        if (reexports.length) {
            const ordered =
                reexports.length > 1 && filterSpace
                    ? [...reexports].sort(
                          (a, b) =>
                              Number(Boolean(b.typeOnly) === Boolean(isType)) -
                              Number(Boolean(a.typeOnly) === Boolean(isType)),
                      )
                    : reexports;
            let fallback = null;
            for (const { specifier, localName, star, isDefault } of ordered) {
                const val = this.imported(
                    evaluator,
                    file,
                    { specifier, name: localName, isNamespace: star, isDefault },
                    seen,
                    isType,
                );
                if (!val) continue;
                if (!filterSpace || ordered.length === 1 || matchesSpace(val, Boolean(isType))) return val;
                fallback ??= val;
            }
            return fallback;
        }
        const node = this.node(`${file.path}#${name}`);
        if (node && (!file.language.separateTypes || node.exported))
            return filterSpace ? evaluator.sharing(file, { node }, Boolean(isType)) : { node };
        return name === "default"
            ? null
            : (evaluator.field(file, "", name) ?? this.fromStars(evaluator, file, name, seen, "", isType));
    }

    /**
     * Whether a definition is a file, or in Rust a module inside of one. A module in a file of its own is another name
     * for that.
     */
    isModule(node) {
        const file = node.kind === "module" ? this.file(node.path) : null;
        return (
            node.kind === "file" ||
            (Boolean(file?.language.isModuleTree) &&
                file.defs[node.id.slice(node.path.length + 1)]?.alias === undefined)
        );
    }

    inModule(evaluator, { id, path }, name, seen, isType) {
        const file = this.file(path); // none for a component without a script
        return file ? this.exported(evaluator, file, name, seen, id.slice(path.length + 1), isType) : null;
    }

    /** What `name` is when another file reads it from `file`, or from a module inside it. */
    exported(evaluator, file, name, seen = new Set(), module = "", isType) {
        const key = `${file.path}#${name}`,
            step = `${key} ${module}`;
        if (seen.has(step)) return null;
        seen.add(step);
        if (module)
            return evaluator.field(file, module, name) ?? this.fromStars(evaluator, file, name, seen, module, isType);
        if (file.language.hasExports) return this.explicitExport(evaluator, file, name, seen, isType);
        // Ids leave out the modules inside a file.
        const all = this.variants(this.node(key)).filter((one) => !evaluator.facts(one).isInner);
        const [inside, called] = ["module", "function"].map((kind) => all.find((one) => one.kind === kind));
        const node = inside ?? all[0],
            versions = node && evaluator.facts(node).versions;
        if (node?.kind === "module")
            return { node, called: () => (called ? { node: called } : evaluator.field(file, "", name)) };
        if (node)
            return versions
                ? evaluator.anyOf(versions.map((suffix) => ({ node: this.node(`${file.path}#${suffix}`) })))
                : { node };
        const variable = evaluator.field(file, "", name),
            [added] = file.language.facadeOf
                ? this.additionsNamed(name).filter(({ node: { path } }) => path === file.path)
                : [];
        if (variable || added)
            return variable ? { ...variable, isStored: file.language.sharesNames } : { node: added.node };
        const imported = file.imports.get(name);
        return (
            (imported && this.imported(evaluator, file, imported, seen)) ??
            this.visible(evaluator, file, name) ??
            (file.language.macroName && this.around(file, "crate") === file
                ? this.visible(evaluator, file, `${name}\u01c3`)
                : null) ??
            this.fromStars(evaluator, file, name, seen) ??
            this.submodule(file, ".", name)
        );
    }
}

/** The term of a called member without what the call adds to it: `user.find` in `user.find<Admin>(id)`. */
function calledTerm(file, term) {
    const [op, of] = file.terms[term];
    return op === "with" || op === "given"
        ? calledTerm(file, of)
        : op === "first"
          ? calledTerm(file, of[0])
          : file.terms[term];
}

/**
 * `User.create()` runs the method of that class. `Shape.area(x)` runs that of another type when `Shape` is an interface
 * or a protocol.
 */
const isMacro = (node) => node.signature?.startsWith("macro_rules!");
const reachesOverrides = ({ node, isInstance, isSelf, isExact, skipsOwn }) =>
    !isExact && !skipsOwn && Boolean(isInstance || isSelf || ["interface", "trait", "module"].includes(node?.kind));

/**
 * Links the uses of files, one file at a time. `emit(source, target, relation, confidence, isTypeOnly, line)` gets each
 * link.
 */
export class Linker {
    constructor(records, resolution, options) {
        const repository = (this.repository = new Repository(records, resolution, options)),
            evaluator = (this.evaluator = new Evaluator(repository));
        repository.readImplementations(evaluator);
        this.subtypes = evaluator.subtypes = new Subtypes(repository, evaluator);
        evaluator.inferParams();
        /**
         * The calls on values that nothing is known about, and by file the names of members that values of outside
         * types have.
         */
        this.unknown = [];
        this.outsideNames = new Map();
    }

    /** The uses in a file, each with the values that it can mean. */
    *usesIn(path) {
        const { evaluator } = this,
            file = this.repository.file(path);
        for (const [suffix, uses] of Object.entries(file?.uses ?? {})) {
            const source = suffix ? `${path}#${suffix}` : path,
                parents = new Set();
            for (let i = 0; i < uses.length; i += 3) {
                const [line, flags, term] = uses.slice(i, i + 3),
                    value = evaluator.evaluate(file, term);
                // Its line in `impl Show for Top` can be in a module that has the type from around it.
                const [type] =
                    (!suffix &&
                        flags & USE.IMPLEMENTS &&
                        file.parents.find(([, parent, at]) => parent === term && at === line)) ||
                    [];
                const owner = type === undefined ? null : evaluator.evaluate(file, type)?.node,
                    from = owner?.path === path ? owner.id : source;
                const args = flags >> ARGUMENTS_SHIFT,
                    called = evaluator.each(
                        value,
                        (one) => (flags & USE.CALL && one?.called?.(one, args ? args - 1 : undefined)) || one,
                    );
                // One of several that a variable holds.
                const isOneOfField = value?.anyOf && value.isField && !(flags & (USE.CALL | USE.EXTENDS));
                yield {
                    path,
                    source: from,
                    flags,
                    line,
                    parents,
                    file,
                    term,
                    values: isOneOfField ? [] : (called?.anyOf ?? [called]),
                };
            }
        }
    }

    /** A type that a header declares without a body is certain for code that also sees the body. */
    isGuess(value, file) {
        return (
            value?.isInferred && (value.isGuess || !value.isUnseen || !this.repository.includes(file, value.node.path))
        );
    }

    /** Whether a stored non-call value should be skipped (keeps exported module-level constants/values/enums/classes). */
    shouldSkipNode(value, node, callEdge, use) {
        const { source, flags, parents } = use;
        if (flags & USE.VALUE_ONLY && FUNCTION_KINDS.has(node.kind)) return true;
        if (value.isInferred && node.kind === "function" && !callEdge) return true;
        if (value.receiver?.isArgInferred && FUNCTION_KINDS.has(node.kind) && !callEdge) return true;
        if (value.isStored && !callEdge) {
            const isExportedModuleValue =
                value.isStored !== "field" &&
                Boolean(node.exported) &&
                (!node.owner || node.kind === "constant") &&
                (HOLDER_KINDS.has(node.kind) || node.kind === "enum" || isClass(node));
            if (!isExportedModuleValue) return true;
        }
        return (
            (node.kind === "file" && !isComponent(node.path)) ||
            (!callEdge && node.id === source) ||
            parents.has(node.id)
        );
    }

    /** Confidence tier for a resolved node link. */
    linkConfidence(value, node, targets, callEdge, count, use) {
        const { path, file } = use;
        const { hasExactArity, replacesByName, hasExports } = file.language;
        const isOne = count !== undefined || hasExactArity || replacesByName;
        const isUnclear = targets.length > 1 && (value.overloads || (isOne && !isClass(node)));
        const isPrivateDispatch =
            callEdge && use.values.length > 1 && node.path !== path && node.exported === false && Boolean(hasExports);
        if (isPrivateDispatch) return "interface_dispatch";
        return this.isGuess(value, file) || this.isGuess(value.receiver, file) || isUnclear ? "inferred" : "extracted";
    }

    /** Emits resolved call/reference links and any dynamic interface_dispatch overrides for `node`. */
    linkNode(value, node, callEdge, count, use, emit) {
        if (this.shouldSkipNode(value, node, callEdge, use)) return;
        const { repository, evaluator, subtypes } = this;
        const { path, source, flags, line } = use,
            isType = Boolean(flags & USE.TYPE);
        const all = isClass(node) && !value.overloads ? repository.mainParts(node) : evaluator.overloads(value, count);
        const targets = !callEdge && value.overloads && node.path === path ? all.filter((o) => o.path === path) : all;
        const confidence = this.linkConfidence(value, node, targets, callEdge, count, use);
        for (const { id } of targets) emit(source, id, callEdge ? "calls" : "references", confidence, isType, line);
        const skipOverrides =
            !callEdge ||
            !value.receiver ||
            !reachesOverrides(value.receiver) ||
            (evaluator.isStatic(node) && !value.receiver.isSelf);
        if (skipOverrides) return;
        for (const { id } of subtypes.overrides(value, targets, count, path))
            emit(source, id, "calls", "interface_dispatch", isType, line);
    }

    /** Handles an unresolved member call: subclass dispatch, outside tracking, or unknown-member queue. */
    linkUnknownMember(value, count, use, emit) {
        const { evaluator, subtypes } = this;
        const { path, source, flags, line, file, term } = use,
            isType = Boolean(flags & USE.TYPE);
        const [op, of, name] = calledTerm(file, term),
            receiver = op === "get" ? evaluator.evaluate(file, of) : null;
        if (evaluator.isOpen(receiver) && (!value || reachesOverrides(receiver))) {
            for (const { id } of subtypes.overrides({ node: { name }, receiver }, [], count, path))
                emit(source, id, "calls", "interface_dispatch", isType, line);
            return;
        }
        if (value) {
            if (receiver?.isOutside && receiver.name && !receiver.isPassedOn && !receiver.from)
                ensureMapSet(this.outsideNames, path).add(name);
            return;
        }
        if (op === "get" && !(flags & USE.NO_GUESS)) this.unknown.push({ ...use, name });
    }

    /** Emits a cross-file reference to an exported module-level value holder preserved across instance/result evaluation. */
    emitValueHolder(value, node, use, emit) {
        const holder = value?.isStored === "field" ? null : value?.valueNode;
        if (!holder || holder.path === use.path || holder.id === use.source || holder === node) return;
        if (!use.parents.has(holder.id))
            emit(use.source, holder.id, "references", "extracted", Boolean(use.flags & USE.TYPE), use.line);
    }

    /** The parents come first in the uses of a file, so a call of a parent such as `Base()` adds nothing to them. */
    link(value, use, emit) {
        const { source, flags, line, parents } = use;
        const node = value?.isInstance || value?.isResult ? null : value?.node;
        const isCall = Boolean(flags & USE.CALL),
            isType = Boolean(flags & USE.TYPE);
        const args = flags >> ARGUMENTS_SHIFT,
            count = args ? args - 1 : undefined;
        const canCallInside = isCall && (value?.isInstance || (HOLDER_KINDS.has(node?.kind) && !value.isAccessor));
        const inside = canCallInside ? this.evaluator.callMember(value) : null;
        if (inside) this.link(inside, use, emit);
        if (flags & (USE.EXTENDS | USE.IMPLEMENTS)) {
            if (!node || node.id === source) return;
            parents.add(node.id);
            emit(source, node.id, flags & USE.EXTENDS ? "extends" : "implements", "extracted", false, line);
            return;
        }
        this.emitValueHolder(value, node, use, emit);
        if (value?.enumNode && !node) {
            if (value.enumNode.id !== source && !parents.has(value.enumNode.id))
                emit(source, value.enumNode.id, "references", "extracted", isType, line);
        } else if (node) {
            const callEdge = isCall || Boolean(flags & USE.CALL_IF_FN && FUNCTION_KINDS.has(node.kind));
            this.linkNode(value, node, callEdge, count, use, emit);
        } else if (isCall && flags & USE.MEMBER) {
            this.linkUnknownMember(value, count, use, emit);
        }
    }
}

/**
 * Links the uses of all files, or of `files`. `guess(name, file, source)` can say what a member of an unknown value
 * likely is, unless values from outside have one with this name, as those in `outsideNames`. Returns these names by
 * file.
 */
export function linkUses(records, resolution, options, { emit, guess, files, outsideNames = new Set() }) {
    const linker = new Linker(records, resolution, options);
    for (const { file } of records)
        if (!files || files.has(file))
            for (const use of linker.usesIn(file)) for (const value of use.values) linker.link(value, use, emit);
    const known = new Set([...outsideNames, ...[...linker.outsideNames.values()].flatMap((names) => [...names])]);
    for (const { name, ...use } of linker.unknown) {
        const args = use.flags >> ARGUMENTS_SHIFT,
            count = args ? args - 1 : undefined,
            srcSuffix = use.source === use.path ? "" : use.source.slice(use.path.length + 1),
            kwArgs = use.file.callKwArgs?.[`${srcSuffix}\0${use.line}\0${use.term}`];
        const node = known.has(name)
            ? null
            : guess(name, use.path, use.source, { count, kwArgs, evaluator: linker.evaluator });
        if (node) linker.link({ node, isInferred: true }, use, emit);
    }
    return Object.fromEntries([...linker.outsideNames].map(([file, names]) => [file, [...names]]));
}
