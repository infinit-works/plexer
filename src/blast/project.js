/** The part of the index that says who uses a file and what these users build on, to link them again after an edit. */
import { statSync } from "node:fs";
import { join } from "node:path";
import { extractAnyFile, syntaxTree } from "../graph/extract-any.js";
import { readExtraction, readKnownFiles, readResolveOptions } from "../graph/extract-cache.js";
import { buildResolutionIndex } from "../graph/resolve/index.js";
import { resolveLuauEdges } from "../graph/luau/resolve-edges.js";
import { Linker } from "../graph/types/links.js";
import { openSqliteStore, prepareStmt } from "../storage/sqlite-store.js";
import { contentHash } from "../util/id.js";
import { contextDirFor, pushMap } from "../util/paths.js";
import { readSourceFileUncached } from "../util/read-cache.js";

/** Past this many files, what a user builds on is taken for something from outside. Nothing is certain about that. */
const MAX_FILES = 250;
const MAX_USERS = 150;

export const fileOf = (id) => id.split("#", 1)[0];
/** The name of a definition in its file, the same for all overloads. */
export const suffixOf = (id) => id.slice(id.indexOf("#") + 1).replace(/~\d+$/, "");
export const lastName = (id) => suffixOf(id).split(".").at(-1);

/** The syntax trees of files as they were extracted. */
const TREES = new WeakMap();

/** What is at the other end of the links of a file, with the end in the file. All ids of its definitions start with its path and "#". */
function linksOf(store, path, from, to) {
    return prepareStmt(store, `SELECT DISTINCT ${from} AS own, ${to} AS other FROM graph_edges WHERE ${from} = ?1 OR (${from} >= ?1 || '#' AND ${from} < ?1 || '$')`).all(path);
}

export class Project {
    constructor(files, options, { texts = new Map(), store = null, known = null } = {}) { Object.assign(this, { files, options, texts, store, known, users: [] }); }

    /** A project that has read none of its files yet. Null without an index. */
    static open(root) {
        const store = openSqliteStore(contextDirFor(root), { create: false, readOnly: true }), known = store && readKnownFiles(store), options = known && readResolveOptions(store, root);
        return options ? new Project(new Map(), options, { store, known }) : null;
    }

    /** Reads files as the index has them, and again where one is different now. */
    read(paths) {
        for (const [path, file] of readExtraction(this.store, paths)) this.files.set(path, file);
        for (const path of paths) this.refresh(path);
    }

    /** Reads the files that can notice a change of these names of a file, and what they build on. `edited` are other files that can have changed. */
    readUsers(path, names, edited) {
        const links = new Map(), last = [...names].map(lastName).filter(Boolean), { store, known } = this;
        for (const { own, other } of linksOf(store, path, "target", "source")) pushMap(links, fileOf(other), own === path ? "" : suffixOf(own));
        const isNear = (suffix) => suffix && [...names].some((name) => name === suffix || name.startsWith(`${suffix}.`) || suffix.startsWith(`${name}.`));
        const isUser = (user, suffixes) => user !== path && known.has(user) && (names.has("") || suffixes.some(isNear) || last.some((name) => this.text(user).includes(name)));
        const users = [...links].filter(([user, suffixes]) => isUser(user, suffixes)).map(([user]) => user).slice(0, MAX_USERS);
        // In Rust, the file with `mod store;` says which names lead to this one.
        const modules = path.endsWith(".rs") ? [...links].filter(([, suffixes]) => suffixes.includes("")).map(([file]) => file) : [];
        const near = new Set([...users, ...modules, ...edited].filter((one) => one !== path && known.has(one))), wanted = new Set([path, ...near]);
        for (const one of wanted) for (const { other } of linksOf(store, one, "source", "target")) if (wanted.size < MAX_FILES && known.has(fileOf(other))) wanted.add(fileOf(other));
        for (const [one, file] of readExtraction(store, [...wanted].filter((one) => !this.files.has(one)))) this.files.set(one, file);
        for (const one of near) this.refresh(one);
        this.users = users;
    }

    /** Reads a file again when it is not what the index has. */
    refresh(path) {
        const known = this.files.get(path), abs = join(this.options.root, path);
        try {
            const { size, mtimeMs } = statSync(abs);
            if (known?.size === size && known.mtimeMs === mtimeMs) return;
            this.texts.delete(path);
            this.files.set(path, this.extract(path, this.text(path)));
        } catch { this.files.delete(path); }
    }

    text(path) {
        if (!this.texts.has(path)) this.texts.set(path, readSourceFileUncached(join(this.options.root, path)) ?? "");
        return this.texts.get(path);
    }

    /** What a file with this text says. */
    extract(path, source) {
        const hash = contentHash(source), known = this.files.get(path);
        if (known?.hash === hash) return known;
        let root = null;
        const file = { hash, rawEdges: [], ...extractAnyFile(path, source, { hash, onTree: (tree) => { root = tree; } }) };
        if (root) TREES.set(file, root);
        return file;
    }

    tree(path) {
        const file = this.files.get(path);
        if (!TREES.has(file)) TREES.set(file, syntaxTree(path, this.text(path)));
        return TREES.get(file);
    }

    /** The same project with another version of one file. */
    with(path, file, source) { return new Project(new Map(this.files).set(path, file), this.options, { texts: new Map(this.texts).set(path, source) }); }

    get nodes() { return this.all ??= [...this.files.values()].flatMap(({ nodes }) => nodes); }
    get rawEdges() { return [...this.files.values()].flatMap(({ rawEdges }) => rawEdges); }

    get linker() {
        return this.linking ??= new Linker(this.rawEdges.filter(({ types }) => types), buildResolutionIndex(this.nodes, this.rawEdges, this.options), this.options);
    }

    /** The links of the Luau files, as `{ source, target, relation, line }`. */
    get luauLinks() {
        if (this.luau) return this.luau;
        this.luau = [];
        resolveLuauEdges(this.nodes, this.rawEdges, (source, target, relation, _confidence, _isType, line) => { this.luau.push({ source, target, relation, line }); }, this.options);
        return this.luau;
    }
}
