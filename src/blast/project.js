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
import { invalidateFileCache, readSourceFileCached } from "../util/read-cache.js";
import { escapeRegExp } from "../util/spans.js";
import { withKnownLoads } from "./written-paths.js";

/** Past this many files, what a user builds on is taken for something from outside. Nothing is certain about that. */
const MAX_FILES = 400;
const MAX_USERS = 150;
/**
 * How many characters of source the versions that are kept for the next edit have together. Their trees take up to 100
 * bytes for each.
 */
const MAX_KEPT_TEXT = 2_000_000;
/** `import(url)` or `import_module(f"plugins.{name}")`: a load whose argument is not only a string. */
const COMPUTED_LOAD = /\b(?:import|require|import_module)\s*\(\s*(?!(["'])[^"'\n]*\1\s*[,)])/;

export const fileOf = (id) => id.split("#", 1)[0];
/** The name of a definition in its file, the same for all overloads. */
export const suffixOf = (id) => id.slice(id.indexOf("#") + 1).replace(/~\d+$/, "");
export const lastName = (id) => suffixOf(id).split(".").at(-1);

/** `src/store.rs` and `src/store/mod.rs` hold the module of the files in `src/store`. */
export const moduleOf = (path) =>
    path.replace(/(?:(?:^|(?<=\/))(?:lib|main|mod)|(?<=\w))\.rs$/, "").replace(/\/?$/, "/");

/** The syntax trees of files as they were extracted, plus a bounded (path, hash) LRU shared across edits and Stop rechecks. */
const TREES = new WeakMap();
const TREE_LRU = new Map();
const MAX_TREE_LRU = 64;

function getTreeLru(key) {
    const hit = TREE_LRU.get(key);
    if (!hit) return null;
    TREE_LRU.delete(key);
    TREE_LRU.set(key, hit);
    return hit;
}

function putTreeLru(key, root) {
    if (!root) return;
    TREE_LRU.delete(key);
    TREE_LRU.set(key, root);
    while (TREE_LRU.size > MAX_TREE_LRU) {
        const oldest = TREE_LRU.keys().next().value;
        if (oldest === undefined) break;
        TREE_LRU.delete(oldest);
    }
}

/** Exposes bounded tree LRU inspection/clearing for unit tests. */
export function _treeLruStats() {
    return { size: TREE_LRU.size, max: MAX_TREE_LRU, keys: [...TREE_LRU.keys()] };
}

export function _clearTreeLru() {
    TREE_LRU.clear();
}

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

/** Barrels/re-exporters that directly re-export from `path`. */
function reexportersOf(store, path) {
    return prepareStmt(
        store,
        "SELECT DISTINCT source FROM graph_edges WHERE (target = ?1 OR (target >= ?1 || '#' AND target < ?1 || '$')) AND relation = 'reexports'",
    )
        .all(path)
        .map(({ source }) => fileOf(source));
}

const BARREL_FILE_RE = /(?:^|\/)(?:index\.[cm]?[jt]sx?|__init__\.pyi?|lib\.rs|mod\.rs|init\.luau?)$/;
const BARREL_TEXT_RE = /\b(?:export\s+(?:type\s+)?(?:\*|\{[^}]*\}\s*from)\b|pub(?:\s*\([^)]*\))?\s+use\b|__all__\s*=)/;

/** Extracts local alias names in `text` that re-export or alias any name in `watchNames` (e.g. `foo as bar`, `type Public = Orig`). */
function barrelAliasesIn(text, watchNames) {
    const out = new Set();
    if (!text || !watchNames.size) return out;
    const bases = [...new Set([...watchNames].map(lastName).filter(Boolean))];
    if (!bases.length) return out;
    const alt = bases.map(escapeRegExp).join("|");
    // `export { foo as bar }`, `pub use a::foo as bar`, `from .a import foo as bar`
    for (const m of text.matchAll(new RegExp(`\\b(?:${alt})\\s+as\\s+([A-Za-z_$][\\w$]*)`, "g"))) out.add(m[1]);
    // `export type Public = ...Orig...`, `pub type Public = ...Orig...`, `type Public = ...Orig...`
    for (const m of text.matchAll(
        new RegExp(`\\btype\\s+([A-Za-z_$][\\w$]*)\\s*(?:<[^>=]*>)?\\s*=[^;\\n]*\\b(?:${alt})\\b`, "g"),
    ))
        out.add(m[1]);
    return out;
}

/** True when `filePath` acts as a barrel/facade (re-exports `path` or exports aliases/re-exports of its symbols). */
function isBarrelCandidate(filePath, text, explicitReexporters, watchNames = null) {
    return (
        explicitReexporters.has(filePath) ||
        BARREL_FILE_RE.test(filePath) ||
        BARREL_TEXT_RE.test(text) ||
        Boolean(watchNames?.size && barrelAliasesIn(text, watchNames).size > 0)
    );
}

/** Strips generics, pointers, references, and qualifiers to recover the clean type path segments. */
function cleanTypeSegments(rawName, fromPath = "") {
    let cleaned = String(rawName ?? "")
        .replace(/^\s*(?:readonly\s+|mut\s+|&\s*(?:'\w+\s+)?(?:mut\s+)?|\*+)*/, "")
        .replace(/<[\s\S]*$/, "");
    if (/\.pyi?$/.test(fromPath)) cleaned = cleaned.replace(/\[[\s\S]*$/, "");
    cleaned = cleaned.replace(/\?\s*$/, "").trim();
    if (!cleaned || /[\s[\]()]/.test(cleaned)) return null;
    return cleaned.split(/::|\./).filter(Boolean);
}

/** Follows a qualified module/namespace type reference (`pkg.Type`, `mod::Type`, `crate::a::B`) via `linker`. */
function resolveQualifiedDecl(repo, ev, file, segs, isType) {
    const [first, ...rest] = segs;
    let cur = null;
    if (first === "crate" || first === "super") {
        const around = repo.around(file, first);
        cur = around ? { node: repo.node(around.path) } : null;
    } else if (first === "self") {
        cur = { node: repo.node(file.path) };
    } else {
        const imp = file.imports.get(first);
        cur =
            (imp && repo.imported(ev, file, imp, new Set(), false)) ||
            (file.path.endsWith(".rs") ? ev.field(file, "", first) : null) ||
            repo.free(ev, file, first, false);
    }
    for (let i = 0; i < rest.length && cur; i++) {
        const seg = rest[i],
            wantType = isType && i === rest.length - 1;
        cur =
            cur.node && repo.isModule(cur.node)
                ? repo.inModule(ev, cur.node, seg, new Set(), wantType)
                : ev.memberFor(file, cur, seg, wantType);
    }
    return cur;
}

const RESOLVED_DECL_CACHE = new WeakMap();

/**
 * Resolves a type or symbol name (bare or qualified like `pkg.Type` / `mod::Type`) referenced in `fromPath`
 * to its defining `{ node, path, root, name }` in `project.files`. Returns null if unknown, outside, or a guess.
 */
export function resolveCrossFileDecl(project, fromPath, rawName, { isType = true } = {}) {
    if (!project?.linker || !fromPath || !rawName) return null;
    const segs = cleanTypeSegments(rawName, fromPath);
    if (!segs?.length) return null;
    let cache = RESOLVED_DECL_CACHE.get(project);
    if (!cache) {
        cache = new Map();
        RESOLVED_DECL_CACHE.set(project, cache);
    }
    const key = `${fromPath}|${segs.join("::")}|${isType ? 1 : 0}`;
    if (cache.has(key)) return cache.get(key);
    cache.set(key, null); // cycle guard
    const { repository: repo, evaluator: ev } = project.linker;
    const file = repo.file(fromPath);
    if (!file) return null;
    let val = null;
    if (segs.length > 1) {
        val = resolveQualifiedDecl(repo, ev, file, segs, isType);
    } else {
        const [name] = segs;
        const imp = file.imports.get(name);
        val =
            (imp && repo.imported(ev, file, imp, new Set(), isType)) ||
            (fromPath.endsWith(".rs") ? ev.field(file, "", name) : null) ||
            repo.free(ev, file, name, isType);
    }
    if (!val?.node || val.isOutside || val.isInferred || val.isGuess || project.linker.isGuess(val, file)) return null;
    if (!project.files.has(val.node.path)) return null;
    const res = {
        node: val.node,
        path: val.node.path,
        root: project.tree(val.node.path),
        name: lastName(val.node.id),
    };
    cache.set(key, res);
    return res;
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

/** Top-level/re-exportable names for barrel matching: avoids matching generic member names like `new`/`get` across unrelated crate files. */
function barrelMatchNames(watchNames, path = "") {
    const isLuau = /\.luau?$/.test(path);
    const out = new Set();
    for (const n of watchNames) {
        if (!n) continue;
        if (!n.includes(".")) {
            out.add(n);
            continue;
        }
        out.add(n.slice(0, n.indexOf(".")));
        if (isLuau) out.add(lastName(n));
    }
    return out;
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
            textHashes: new Map(),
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

    /** Expands one barrel file into downstream consumer candidates and optional next-hop barrels. */
    expandBarrelHop(barrel, path, names, watchNames, hop, consumerSet, consumers, nextFrontier) {
        const { store, known } = this;
        const bText = this.text(barrel);
        const matchNames = barrelMatchNames(watchNames, path);
        for (const alias of barrelAliasesIn(bText, matchNames)) {
            watchNames.add(alias);
            matchNames.add(alias);
        }
        const isNamed = inText(matchNames);
        const nextExplicit = new Set(reexportersOf(store, barrel).filter((f) => f !== path && known.has(f)));
        for (const { other } of linksOf(store, barrel, "target", "source")) {
            const user = fileOf(other);
            if (user === barrel || consumerSet.has(user) || !known.has(user)) continue;
            const uText = this.text(user);
            const matchesName = names.has("") || isNamed(uText);
            if (
                hop === 0 &&
                (nextExplicit.has(user) || (matchesName && isBarrelCandidate(user, uText, nextExplicit, matchNames)))
            ) {
                nextFrontier.push(user);
            }
            if (!matchesName) continue;
            consumerSet.add(user);
            consumers.push(user);
            if (consumers.length >= 48) break;
        }
    }

    /**
     * Collects bounded 2-hop barrel/re-export consumers (`path -> B1 -> B2 -> C`) so edits to a symbol re-exported
     * or type-aliased through facade/barrel files still check downstream callers without blowing up `MAX_FILES`.
     */
    barrelExpansion(path, names, directImporters) {
        const { store, known } = this;
        const explicit0 = new Set(reexportersOf(store, path).filter((f) => f !== path && known.has(f)));
        const watchNames = new Set(names),
            barrels = new Set(),
            consumers = [],
            consumerSet = new Set([path]);
        const seedNames = barrelMatchNames(watchNames, path);
        const seedNamed = inText(seedNames);
        const seedBarrels = [...new Set([...explicit0, ...directImporters])].slice(0, 32);
        let frontier = seedBarrels.filter((f) => {
            if (explicit0.has(f)) return true;
            const fText = this.text(f);
            if (!isBarrelCandidate(f, fText, explicit0, seedNames)) return false;
            return names.has("") || seedNamed(fText) || barrelAliasesIn(fText, seedNames).size > 0;
        });
        for (let hop = 0; hop < 2 && frontier.length && consumers.length < 48; hop++) {
            const nextFrontier = [];
            for (const barrel of frontier.slice(0, 20)) {
                if (barrels.has(barrel)) continue;
                barrels.add(barrel);
                this.expandBarrelHop(barrel, path, names, watchNames, hop, consumerSet, consumers, nextFrontier);
            }
            frontier = nextFrontier;
        }
        return { barrels: [...barrels], consumers };
    }

    /** Orders text-mention fallback candidates: direct importers first, then barrel/2-hop users, then others. */
    prioritizeFallback(path, fallback, links, directImporters, barrelConsumers) {
        if (!fallback.length) return [];
        const { store, known } = this;
        const barrelUsers = new Set(barrelConsumers);
        for (const imp of directImporters.slice(0, 40)) {
            for (const { other } of linksOf(store, imp, "target", "source")) {
                const f = fileOf(other);
                if (f !== path && known.has(f)) barrelUsers.add(f);
            }
        }
        return [
            ...fallback.filter((user) => links.has(user)),
            ...fallback.filter((user) => !links.has(user) && barrelUsers.has(user)),
            ...fallback.filter((user) => !links.has(user) && !barrelUsers.has(user)),
        ];
    }

    /** Expands `wanted` with files imported by `seeds`, capped at `MAX_FILES`. */
    expandUsedFiles(wanted, seeds) {
        const { store, known } = this;
        for (const one of seeds) {
            for (const file of filesUsedBy(store, one)) {
                if (wanted.size < MAX_FILES && known.has(file)) wanted.add(file);
            }
        }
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
        const loaders = usersOfFolder(store, posix.dirname(path)).filter((user) => user !== path && known.has(user));
        const isNear = (suffix) =>
            suffix &&
            [...names].some(
                (name) => name === suffix || name.startsWith(`${suffix}.`) || suffix.startsWith(`${name}.`),
            );
        const isUser = (user, suffixes) =>
            user !== path && known.has(user) && (names.has("") || suffixes.some(isNear) || isNamed(this.text(user)));
        const found = [...links].filter(([user, suffixes]) => isUser(user, suffixes)).map(([user]) => user);
        const directImporters = [...links.keys()].filter((user) => user !== path && known.has(user));
        const { barrels, consumers: barrelConsumers } = this.barrelExpansion(path, names, directImporters);
        const prioritizedFallback = this.prioritizeFallback(path, fallback, links, directImporters, barrelConsumers);
        const goPkgSiblings = path.endsWith(".go")
            ? [...known.keys()]
                  .filter((f) => f !== path && f.endsWith(".go") && posix.dirname(f) === posix.dirname(path))
                  .slice(0, 40)
            : [];
        const valid = (list) => [...new Set(list)].filter((user) => user !== path && known.has(user));
        const primary = valid([...others, ...loaders, ...found, ...barrelConsumers, ...goPkgSiblings]);
        const all = valid([...primary, ...prioritizedFallback]);
        const users = all.slice(0, MAX_USERS);
        const primarySet = new Set(primary);
        const rustMods = path.endsWith(".rs") ? [...this.modulesAround(path)] : [];
        const primaryNear = [...users.filter((u) => primarySet.has(u)), ...barrels, ...rustMods, ...edited].filter(
            (one) => one !== path,
        );
        const secondaryNear = users.filter((u) => !primarySet.has(u) && u !== path);
        const wanted = new Set([path, ...primaryNear]);
        this.expandUsedFiles(wanted, wanted);
        for (const one of secondaryNear) wanted.add(one);
        this.expandUsedFiles(wanted, secondaryNear);
        this.take([...wanted]);
        for (const one of new Set([...primaryNear, ...secondaryNear])) this.refresh(one);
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
            invalidateFileCache(abs);
            this.texts.delete(path);
            this.textHashes.delete(path);
            const file = this.extract(path, this.text(path));
            if (file.nodes) this.files.set(path, file); // Settings and docs have no definitions.
        } catch {
            invalidateFileCache(abs);
            this.texts.delete(path);
            this.textHashes.delete(path);
            this.files.delete(path);
        }
    }

    text(path) {
        if (!this.texts.has(path))
            this.texts.set(path, tryFsCall(null, () => readSourceFileCached(join(this.options.root, path))) ?? "");
        return this.texts.get(path);
    }

    textHash(path) {
        if (!this.textHashes.has(path)) {
            const file = this.files.get(path);
            const source = this.text(path);
            this.textHashes.set(path, file?.hash && file.source === source ? file.hash : contentHash(source));
        }
        return this.textHashes.get(path);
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
        if (root) {
            TREES.set(file, root);
            putTreeLru(`${path}\0${hash}`, root);
        }
        return file;
    }

    tree(path) {
        const file = this.files.get(path);
        if (file && TREES.has(file)) return TREES.get(file);
        const hash = this.textHash(path);
        const lruKey = `${path}\0${hash}`;
        const cached = getTreeLru(lruKey);
        if (cached) {
            if (file) TREES.set(file, cached);
            return cached;
        }
        const root = syntaxTree(path, this.text(path));
        if (root) {
            putTreeLru(lruKey, root);
            if (file) TREES.set(file, root);
        }
        return root;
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
