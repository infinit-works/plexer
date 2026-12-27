import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { SQLITE_SCHEMA_VERSION } from "../storage/sqlite-store.js";

const SRC = fileURLToPath(new URL("..", import.meta.url));

/**
 * Code whose output is stored in the index, relative to `src/`. Changing any of it rebuilds every index, and
 * missing one leaves indexes silently wrong, so `test/graph/extractor-stamp.test.js` checks the list against the
 * imports of the build.
 */
export const EXTRACTOR_DIRS = [
    "graph/breadth",
    "graph/extract",
    "graph/luau",
    "graph/queries",
    "graph/resolve",
    "graph/types",
    "../grammars",
];
export const EXTRACTOR_FILES = [
    ...["build-index", "docs-md", "search-index", "words"].map((f) => `ask/${f}.js`),
    ...["graph-store", "node-file", "scopes", "symbol-query"].map((f) => `context/${f}.js`),
    ...[
        "adapters",
        "artifact-code-links",
        "artifact-docs",
        "artifact-links",
        "artifact-manifests",
        "artifact-schemas",
        "artifact-shared",
        "artifact-workflows",
        "ast-cas",
        "build",
        "cards",
        "code-mentions",
        "communities",
        "container",
        "contract-facts",
        "extract",
        "extract-any",
        "extract-cache",
        "extract-files",
        "extract-worker",
        "extractor-stamp",
        "fingerprint",
        "generic",
        "grammars",
        "last-trees",
        "manifest-mounts",
        "map",
        "parse-timeout",
        "resolve",
        "rewrites",
        "syntax-tree",
        "scope-discovery",
        "seed",
        "source-files",
        "update",
        "walk-config",
    ].map((f) => `graph/${f}.js`),
    ...["git-history", "sqlite-query", "sqlite-store", "wiring-io", "worktree"].map((f) => `storage/${f}.js`),
    ...[
        "cache-target",
        "card-ownership",
        "cas",
        "fs",
        "git",
        "git-history",
        "graph-types",
        "id",
        "jsonc",
        "languages",
        "paths",
        "read-cache",
        "source",
        "spans",
        "state",
        "tokenize",
    ].map((f) => `util/${f}.js`),
];
/** Reached by the build's imports, but unable to change what it stores. A test checks that every file the build imports is in one of the two lists. */
export const NOT_EXTRACTOR_FILES = new Map([
    ["context/commands.js", "test and build commands, read when someone asks for the map"],
    ["util/lap.js", "times for developers"],
    ["util/session.js", "hook session state, re-exported by util/spans.js"],
]);
const PARSER_PACKAGES = ["tree-sitter-wasm", "web-tree-sitter"];

export function pruneSidecars(cacheDir, prefix, keep = 2) {
    try {
        const entries = readdirSync(cacheDir);
        for (const suffix of [".json", ".delta.jsonl"]) {
            const mine = entries
                .filter((f) => f.startsWith(`${prefix}.`) && f.endsWith(suffix))
                .map((f) => {
                    const full = join(cacheDir, f);
                    return { full, mtimeMs: statSync(full).mtimeMs };
                })
                .sort((a, b) => b.mtimeMs - a.mtimeMs);
            for (const f of mine.slice(keep)) rmSync(f.full, { force: true });
        }
    } catch {
        /* non-critical */
    }
}

let memoizedStamp;
/** Identifies the code that built an index. An index from a different stamp is rebuilt in full. */
export function extractorStamp() {
    if (memoizedStamp === undefined) memoizedStamp = computeExtractorStamp();
    return memoizedStamp;
}

/** Neither parser package exports its `package.json`, so read it from the folder Node would load. */
function installedVersion(name) {
    for (const dir of createRequire(import.meta.url).resolve.paths(name) ?? []) {
        try {
            return JSON.parse(readFileSync(join(dir, name, "package.json"), "utf8")).version;
        } catch {
            /* try the parent folder */
        }
    }
    return "missing";
}

/** `src` is the source folder to hash, for tests. File times and the Plexer version do not count. */
export function computeExtractorStamp({
    src = SRC,
    schema = SQLITE_SCHEMA_VERSION,
    parserVersion = installedVersion,
} = {}) {
    try {
        const h = createHash("sha256");
        // Bump `extract` to invalidate indexes for a reason the code itself does not show.
        h.update(`schema:${schema}\0extract:2\n`);
        for (const name of PARSER_PACKAGES) h.update(`${name}\0${parserVersion(name)}\n`);
        const files = [...EXTRACTOR_FILES];
        for (const dir of EXTRACTOR_DIRS) for (const f of readdirSync(join(src, dir)).sort()) files.push(`${dir}/${f}`);
        for (const f of files) {
            const body = readFileSync(join(src, f));
            h.update(`${f}\0${body.length}\0`).update(body);
        }
        return h.digest("hex").slice(0, 16);
    } catch {
        return null;
    }
}
