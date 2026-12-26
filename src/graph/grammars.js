/** Loads the grammars and parses with them. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseTreeWithTimeout } from "./parse-timeout.js";
import { parserFor, parseSyntax } from "./syntax-tree.js";

const require = createRequire(import.meta.url);
const OWN_GRAMMARS = new URL("../../grammars/", import.meta.url);
const missing = new Set();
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

/** The grammar with this name, or null when it is not installed or can't be loaded. */
export async function loadGrammar(name) {
    if (missing.has(name)) return null;
    await start();
    const bytes = grammarBytes(name);
    if (bytes && name === "swift") clearScannerMemory(bytes);
    const language = bytes ? await treeSitter.Language.load(bytes).catch(() => null) : null;
    if (!language) missing.add(name);
    return language;
}

export const compileQuery = (language, text) => new treeSitter.Query(language, text);

/** Parses into plain objects. Returns null and sets `error` or `timeoutMs` on `failure` when the source can't be parsed. */
export function parsePlain(language, source, options = {}) {
    try { return parseSyntax(treeSitter, language, source, options); }
    catch (error) { if (options.failure) options.failure.error = error.message; return null; }
}

/** Parses into the nodes of the parser. The caller deletes `_tree` when it is done with them. */
export function parseWasm(language, source) {
    const { tree } = treeSitter ? parseTreeWithTimeout(parserFor(treeSitter, language), source) : {};
    return tree ? Object.assign(tree.rootNode, { _tree: tree }) : null;
}
