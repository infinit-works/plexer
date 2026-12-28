/** The part of the index that says who uses a file and what these users build on, to link them again after an edit. */
import { statSync } from "node:fs";
import { join, posix } from "node:path";
import { extractAnyFile, syntaxTree } from "../graph/extract-any.js";
import { readExtraction, readKnownFiles, readResolveOptions } from "../graph/extract-cache.js";
import { reachable } from "../util/languages.js";
import { resolveImportTargetForFile } from "../graph/resolve/imports.js";
import { buildResolutionIndex } from "../graph/resolve/index.js";
import { resolveLuauEdges } from "../graph/luau/resolve-edges.js";
import { Linker } from "../graph/types/links.js";
import { openSqliteStore, prepareStmt } from "../storage/sqlite-store.js";
import { tryFsCall } from "../util/fs.js";
import { contentHash } from "../util/id.js";
import { contextDirFor, pushMap } from "../util/paths.js";
import { readSourceFileUncached } from "../util/read-cache.js";
import { escapeRegExp } from "../util/spans.js";
import { withKnownLoads } from "./written-paths.js";

/** Past this many files, what a user builds on is taken for something from outside. Nothing is certain about that. */
const MAX_FILES = 400;
const MAX_USERS = 150;
/**
 * How many characters of source the versions that are kept for the next edit have together. Their trees take up to 100
 * bytes for each.
 */
const MAX_KEPT_TEXT = 500_000;
/** `import(url)` or `import_module(f"plugins.{name}")`: a load whose argument is not only a string. */
const COMPUTED_LOAD = /\b(?:import|require|import_module)\s*\(\s*(?!(["'])[^"'\n]*\1\s*[,)])/;

export const fileOf = (id) => id.split("#", 1)[0];
/** The name of a definition in its file, the same for all overloads. */
export const suffixOf = (id) => id.slice(id.indexOf("#") + 1).replace(/~\d+$/, "");
export const lastName = (id) => suffixOf(id).split(".").at(-1);

/** `src/store.rs` and `src/store/mod.rs` hold the module of the files in `src/store`. */
export const moduleOf = (path) =>
    path.replace(/(?:(?:^|(?<=\/))(?:lib|main|mod)|(?<=\w))\.rs$/, "").replace(/\/?$/, "/");

/** The syntax trees of files as they were extracted. */
const TREES = new WeakMap();

/**
 * What is at the other end of the links of a file, with the end in the file. All ids of its definitions start with its
 * path and "#".
 */
function linksOf(store, path, from, to) {
    return prepareStmt(
        store,
        `SELECT DISTINCT ${from} AS own, ${to} AS other FROM graph_edges WHERE ${from} = ?1 OR (${from} >= ?1 || '#' AND ${from} < ?1 || '$')`,
    ).all(path);
}

/** The files that a file uses. */
function filesUsedBy(store, path) {
    const file = "substr(target, 1, instr(target || '#', '#') - 1)";
    return prepareStmt(
        store,
        `SELECT DISTINCT ${file} AS file FROM graph_edges WHERE source = ?1 OR (source >= ?1 || '#' AND source < ?1 || '$')`,
    )
        .all(path)
        .map(({ file }) => file);
}

/** Tells for a text whether one of these names is in it. */
function inText(names) {
    const last = [...new Set([...names].map(lastName).filter(Boolean))],
        pattern = new RegExp(`(?<!\\w)(?:${last.map(escapeRegExp).join("|")})(?!\\w)`);
    return (text) => last.length > 0 && pattern.test(text);
}

/** The files that read or load something from a folder by a path that they put together. */
function usersOfFolder(store, folder) {
    const query =
        "SELECT DISTINCT source FROM graph_edges WHERE target IN (?1, ?1 || '/') AND relation IN ('asset_link', 'dynamic_load')";
    return prepareStmt(store, query)
        .all(folder)
        .map(({ source }) => fileOf(source));
}

/**
 * The files of the last project, for the next edit in the background service: as the index had them, and the versions
 * that were read.
 */
let last = { root: null, facts: new Map(), versions: new Map() };

function keptFor(root, known) {
    const isSame = ([path, { hash, mtimeMs }]) => known.get(path)?.hash === hash && known.get(path).mtimeMs === mtimeMs,
        isSameRoot = last.root === root;
    let size = 0;
    const facts = isSameRoot && last.facts.size <= MAX_FILES ? [...last.facts].filter(isSame) : [];
    const versions = isSameRoot
        ? [...last.versions]
              .reverse()
              .filter(([, file]) => (size += file.source.length) <= MAX_KEPT_TEXT)
              .reverse()
        : [];
    last = { root, facts: new Map(facts), versions: new Map(versions) };
    return last;
}

export class Project {
    constructor(
        files,
        options,
        { texts = new Map(), store = null, known = null, facts = new Map(), versions = new Map() } = {},
    ) {
        Object.assign(this, {
            files,
            options,
            texts,
            store,
            known,
            facts,
            versions,
            users: [],
            unchecked: 0,
            loads: [],
        });
    }

    /** A project that has read none of its files yet. Null without an index. */
    static open(root) {
        const store = openSqliteStore(contextDirFor(root), { create: false, readOnly: true });
        const known = store && readKnownFiles(store),
            options = known && readResolveOptions(store, root);
        return options ? new Project(new Map(), options, { store, known, ...keptFor(root, known) }) : null;
    }

    /** The same project before it read its files, for the next search. What it knows about them stays. */
    get again() {
        return new Project(new Map(), this.options, this);
    }

    /** Takes files as the index has them. */
    take(paths) {
        for (const [path, file] of readExtraction(
            this.store,
            paths.filter((path) => !this.facts.has(path)),
        ))
            this.facts.set(path, file);
        for (const path of paths)
            if (!this.files.has(path) && this.facts.has(path)) this.files.set(path, this.facts.get(path));
    }

    /** Reads files as the index has them, and again where one is different now. */
    read(paths) {
        this.take(paths);
        for (const path of paths) this.refresh(path);
    }

    /** True when the index was made after this edit. It has no links to what the edit took away then. */
    has(path, afterText) {
        const hash = this.known.get(path)?.hash;
        return afterText ? hash === contentHash(afterText) : !hash;
    }

    /**
     * The files that can use another one and have one of these names in their text.
     * Ranks files mentioning removed/distinctive names and files near `path` first so large workspaces do not drop
     * broken callers behind generic name collisions.
     */
    mentioning(path, names, removed = new Set()) {
        const isNamed = inText(names),
            hasRemoved = removed.size ? inText(removed) : null;
        const dir = posix.dirname(path),
            topDir = dir.split("/").slice(0, 2).join("/");
        const hits = [];
        for (const one of this.known.keys()) {
            if (one === path || !reachable(one, path)) continue;
            const text = this.text(one);
            if (!isNamed(text)) continue;
            const rank =
                (hasRemoved?.(text) ? 0 : 4) +
                (posix.dirname(one) === dir ? 0 : topDir && one.startsWith(`${topDir}/`) ? 1 : 2);
            hits.push([rank, one]);
        }
        hits.sort((a, b) => a[0] - b[0]);
        return hits.map(([, one]) => one);
    }

    /**
     * Reads the files that can notice a change of these names of a file, and what they build on. `edited` are other
     * files that can have changed, `others` users already known before the edit, and `fallback` text-mention candidates
     * used when the index already reflects the edited file.
     */
    readUsers(path, names, edited, others, fallback = []) {
        const links = new Map(),
            isNamed = inText(names),
            { store, known } = this;
        for (const { own, other } of linksOf(store, path, "target", "source"))
            pushMap(links, fileOf(other), own === path ? "" : suffixOf(own));
        // They call what they load by any name, such as `plugin.default`.
        const loaders = usersOfFolder(store, posix.dirname(path)).filter((user) => user !== path && known.has(user));
        const isNear = (suffix) =>
            suffix &&
            [...names].some(
                (name) => name === suffix || name.startsWith(`${suffix}.`) || suffix.startsWith(`${name}.`),
            );
        const isUser = (user, suffixes) =>
            user !== path && known.has(user) && (names.has("") || suffixes.some(isNear) || isNamed(this.text(user)));
        const found = [...links].filter(([user, suffixes]) => isUser(user, suffixes)).map(([user]) => user);
        // Any file that still has a graph edge to `path` (e.g., imports `path`) ranks ahead of raw text mentions,
        // and files importing a direct importer (1-hop re-export/barrel) rank ahead of distant text matches.
        const directImporters = [...links.keys()].filter((user) => user !== path && known.has(user));
        const barrelUsers = new Set();
        if (fallback.length) {
            for (const imp of directImporters.slice(0, 40)) {
                for (const { other } of linksOf(store, imp, "target", "source")) {
                    const f = fileOf(other);
                    if (f !== path && known.has(f)) barrelUsers.add(f);
                }
            }
        }
        const prioritizedFallback = fallback.length
            ? [
                  ...fallback.filter((user) => links.has(user)),
                  ...fallback.filter((user) => !links.has(user) && barrelUsers.has(user)),
                  ...fallback.filter((user) => !links.has(user) && !barrelUsers.has(user)),
              ]
            : [];
        const primary = [...new Set([...others, ...loaders, ...found])].filter(
            (user) => user !== path && known.has(user),
        );
        const all = [...new Set([...primary, ...prioritizedFallback])].filter(
            (user) => user !== path && known.has(user),
        );
        const users = all.slice(0, MAX_USERS);
        const primarySet = new Set(primary);
        const rustMods = path.endsWith(".rs") ? [...this.modulesAround(path)] : [];
        const primaryNear = [...users.filter((u) => primarySet.has(u)), ...rustMods, ...edited].filter(
            (one) => one !== path,
        );
        const secondaryNear = users.filter((u) => !primarySet.has(u) && u !== path);
        const near = new Set([...primaryNear, ...secondaryNear]);
        // Expand dependencies of direct/linked users first so unrelated text-mention files cannot starve `MAX_FILES`.
        const wanted = new Set([path, ...primaryNear]);
        for (const one of wanted) {
            for (const file of filesUsedBy(store, one))
                if (wanted.size < MAX_FILES && known.has(file)) wanted.add(file);
        }
        for (const one of secondaryNear) wanted.add(one);
        for (const one of secondaryNear) {
            for (const file of filesUsedBy(store, one))
                if (wanted.size < MAX_FILES && known.has(file)) wanted.add(file);
        }
        this.take([...wanted]);
        for (const one of near) this.refresh(one);
        this.users = users;
        this.unchecked = all.length - users.length;
        const written = (one) => withKnownLoads(this.text(one), one, path, (file) => known.has(file));
        this.loads = users
            .filter((one) => COMPUTED_LOAD.test(this.text(one)))
            .map((one) => [one, written(one)])
            .filter(([one, text]) => text !== this.text(one));
    }

    /**
     * In Rust, the files with `mod store;` for this one, and those with a `mod` for them, up to the root. They say
     * which names lead here.
     */
    modulesAround(path) {
        const all = new Set([path]);
        for (const file of all) {
            const above = linksOf(this.store, file, "target", "source")
                .filter(({ own, other }) => own === file && other === fileOf(other))
                .map(({ other }) => other);
            for (const one of above) if (moduleOf(file).startsWith(moduleOf(one)) && this.known.has(one)) all.add(one);
        }
        return all;
    }

    /** The files that a new version of a file imports and the old one did not. */
    newImports(path, old, now) {
        const specifiers = ({ rawEdges }) => new Set(rawEdges.map(({ specifier }) => specifier).filter(Boolean)),
            known = specifiers(old);
        const added = [...specifiers(now)].filter((one) => !known.has(one));
        if (!added.length) return [];
        const files = [...this.known.keys()]
            .filter((one) => reachable(path, one))
            .map((one) => ({ id: one, path: one, kind: "file" }));
        const index = buildResolutionIndex(files, [], this.options);
        return added
            .map((specifier) => resolveImportTargetForFile(specifier, path, index, this.options))
            .filter((one) => this.known.has(one));
    }

    /** Reads a file again when it is not what the index has. */
    refresh(path) {
        const known = this.files.get(path),
            abs = join(this.options.root, path);
        try {
            const { size, mtimeMs } = statSync(abs);
            if (known?.size === size && known.mtimeMs === mtimeMs) return;
            this.texts.delete(path);
            const file = this.extract(path, this.text(path));
            if (file.nodes) this.files.set(path, file); // Settings and docs have no definitions.
        } catch {
            this.files.delete(path);
        }
    }

    text(path) {
        if (!this.texts.has(path))
            this.texts.set(path, tryFsCall(null, () => readSourceFileUncached(join(this.options.root, path))) ?? "");
        return this.texts.get(path);
    }

    /** What a file with this text says. */
    extract(path, source) {
        const hash = contentHash(source),
            version = `${path} ${hash}`,
            known = this.facts.get(path) ?? this.files.get(path);
        const read =
            this.versions.get(version) ?? (known?.hash === hash ? null : this.parse(path, source, hash, known));
        if (!read) return known;
        if (read.warning) return read; // It took too long to parse, which can work the next time.
        this.versions.delete(version);
        this.versions.set(version, read); // the one used last stays longest
        return read;
    }

    parse(path, source, hash, known) {
        const isLuau = known?.nodes.some(({ luauMode }) => luauMode);
        let root = null;
        const file = {
            hash,
            source,
            rawEdges: [],
            ...extractAnyFile(path, source, {
                hash,
                isLuau,
                onTree: (tree) => {
                    root = tree;
                },
            }),
        };
        if (root) TREES.set(file, root);
        return file;
    }

    tree(path) {
        const file = this.files.get(path);
        if (!TREES.has(file)) TREES.set(file, syntaxTree(path, this.text(path)));
        return TREES.get(file);
    }

    /**
     * The same project with another version of one file, and with what its users load by a path that they put together.
     */
    with(path, source) {
        const texts = new Map([...this.loads, [path, source]]),
            files = [...texts].map(([one, text]) => [one, this.extract(one, text)]);
        return new Project(new Map([...this.files, ...files]), this.options, {
            texts: new Map([...this.texts, ...texts]),
            known: this.known,
            versions: this.versions,
        });
    }

    get nodes() {
        return (this.all ??= [...this.files.values()].flatMap(({ nodes }) => nodes));
    }
    get rawEdges() {
        return (this.edges ??= [...this.files.values()].flatMap(({ rawEdges }) => rawEdges));
    }

    get linker() {
        const { rawEdges, options } = this;
        return (this.linking ??= new Linker(
            rawEdges.filter(({ types }) => types),
            buildResolutionIndex(this.nodes, rawEdges, options),
            options,
        ));
    }

    /** The links of the Luau files, as `{ source, target, relation, line }`. */
    get luauLinks() {
        if (this.luau) return this.luau;
        const links = [];
        resolveLuauEdges(
            this.nodes,
            this.rawEdges,
            (source, target, relation, _confidence, _isType, line) => {
                links.push({ source, target, relation, line });
            },
            this.options,
        );
        return (this.luau = links);
    }
}
