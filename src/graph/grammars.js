/** Loads the grammars and parses with them. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { CONTAINER_LANGS, containerLangOf, DEPTH_EXTENSIONS, GENERIC_LANGS, genericLangOf, languageOf } from "./languages.js";
import { rewrite } from "./rewrites.js";
import { parseBest, parserFor, parseSyntax } from "./syntax-tree.js";

const require = createRequire(import.meta.url);
const OWN_GRAMMARS = new URL("../../grammars/", import.meta.url);
const ALL = [...DEPTH_EXTENSIONS.map(({ grammar }) => grammar), ...[...GENERIC_LANGS, ...CONTAINER_LANGS].map(({ name }) => name)];
/** The loaded grammars by name. Null for one that is not installed or can't be loaded. */
const loaded = new Map(), loading = new Map();
let treeSitter = null, starting = null;

async function start() {
    starting ??= import("web-tree-sitter").then(async (module) => { await module.Parser.init(); treeSitter = module; });
    try { await starting; } catch (error) { starting = null; throw error; }
}

function grammarBytes(name) {
    try { return readFileSync(new URL(`tree-sitter-${name}.wasm`, OWN_GRAMMARS)); } catch { /* The package has the others. */ }
    try { return readFileSync(require.resolve(`tree-sitter-wasm/${name}/tree-sitter-${name}.wasm`)); } catch { return null; }
}

/**
 * The scanner of the Swift grammar starts with `calloc(0, 4)`: memory that still holds what was there before. It then takes most code
 * after the first file for a raw string, with errors that are none and 10 times the time. This makes it `calloc(1, 4)`.
 */
function clearScannerMemory(bytes) {
    const at = bytes.indexOf(Buffer.from([0x41, 0, 0x41, 4, 0x10]));
    if (at >= 0) bytes[at + 1] = 1;
}

async function load(name) {
    await start();
    const bytes = grammarBytes(name);
    if (bytes && name === "swift") clearScannerMemory(bytes);
    loaded.set(name, bytes ? await treeSitter.Language.load(bytes).catch(() => null) : null);
}

/** The name of the grammar for the code of a file, or null. */
export const grammarNameOf = (path) => languageOf(path) ?? genericLangOf(path)?.name ?? null;

/** The names of all grammars that these files need, or grammars given by name. */
function namesFor(filesOrNames, isLuau) {
    const names = new Set(isLuau ? ["luau"] : []);
    for (const one of filesOrNames) {
        const name = containerLangOf(one)?.name ?? grammarNameOf(one) ?? (ALL.includes(one) ? one : null);
        if (name) names.add(name);
        if (name === "c") names.add("cpp"); // A file that ends in ".h" can be C++.
        if (CONTAINER_LANGS.some((language) => language.name === name)) names.add("typescript").add("tsx");
    }
    return [...names];
}

/**
 * Loads what these files need. Until then, a file has no definitions and no syntax errors. With `isLuau`, a `.lua` file is Luau.
 * Grammars can also be given by name, and without arguments all are loaded.
 */
export async function warmGrammars(filesOrNames = ALL, isLuau = false) {
    await Promise.all(namesFor(filesOrNames, isLuau).filter((name) => !loaded.has(name)).map((name) => {
        if (!loading.has(name)) loading.set(name, load(name).finally(() => loading.delete(name)));
        return loading.get(name);
    }));
}

export const areGrammarsLoaded = (files) => namesFor(files).every((name) => loaded.has(name));

/** A loaded grammar, or null. */
export const grammarOf = (name) => loaded.get(name) ?? null;

export const compileQuery = (language, text) => new treeSitter.Query(language, text);

/** Replaces what the grammar `name` does not know, see `rewrites.js`. */
const rewriterOf = (name) => (code, isBroken) => rewrite(code, name, isBroken);

/** Parses into plain objects, with the rewrites for the grammar `name`. Returns null and sets `error` or `timeoutMs` on `failure` when the source can't be parsed. */
export function parsePlain(language, source, options = {}) {
    try { return parseSyntax(treeSitter, language, source, { ...options, rewrite: rewriterOf(options.name) }); }
    catch (error) { if (options.failure) options.failure.error = error.message; return null; }
}

/** Parses into the nodes of the parser. The caller deletes `_tree` when it is done with them. Without a `name`, all text stays the same. */
export function parseWasm(language, source, name) {
    const { tree } = treeSitter ? parseBest(parserFor(treeSitter, language), source, rewriterOf(name)) : {};
    return tree ? Object.assign(tree.rootNode, { _tree: tree }) : null;
}
