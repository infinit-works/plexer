/** Extraction by file name, for every supported language. */
import { wordsOfFile } from "../ask/words.js";
import { contentHash } from "../util/id.js";
import { readSourceFileUncached } from "../util/read-cache.js";
import { readAstCasEntry } from "./ast-cas.js";
import { extractContainer, warmContainerGrammars } from "./container.js";
import { extractFile } from "./extract.js";
import { depthTree, warmDepthGrammars } from "./extract/core.js";
import { extractGeneric, genericTree, warmGenericGrammars } from "./generic.js";
import { containerLangOf, genericLangOf, languageOf } from "./languages.js";

/** Loads what `extractAnyFile` needs for these files. Without it, a file of a language that is not loaded yet has no definitions. */
export async function warmGrammarsFor(paths, isLuau = false) {
    const containers = new Set(), depth = new Set(), generic = new Set(isLuau ? ["luau"] : []);
    for (const path of paths) {
        const container = containerLangOf(path), language = container ? null : languageOf(path);
        if (container) containers.add(container.name);
        else if (language) depth.add(language);
        else if (genericLangOf(path)) generic.add(genericLangOf(path).name);
    }
    await Promise.all([
        containers.size && warmContainerGrammars([...containers]),
        depth.size && warmDepthGrammars([...depth]),
        generic.size && warmGenericGrammars([...generic]),
    ]);
}

/** The nodes and raw edges of a file, or null when no grammar covers it. With `isLuau`, a `.lua` file is Luau. `onTree` gets the syntax tree. */
export function extractAnyFile(path, source, { hash, isLuau, onTree } = {}) {
    if (containerLangOf(path)) return extractContainer(path, source);
    if (languageOf(path)) return extractFile(path, source, languageOf(path), { bodyHash: hash, onTree });
    if (genericLangOf(path)) return extractGeneric(path, source, genericLangOf(path).name, { luauMode: isLuau, onTree });
    return null;
}

/** The syntax tree of a file whose grammar is loaded, or null. */
export const syntaxTree = (path, source) => (containerLangOf(path) ? null : languageOf(path) ? depthTree(path, source) : genericTree(path, source));

/** Starts the hash of a file that did not go well, as after a timeout on a busy machine. The next build tries it once more. */
export const AGAIN = "again:";

/**
 * Reads and extracts a file for the index. `isShared` says that another checkout already did it. A file that can't be read or
 * parsed has an `error` instead of definitions, and one that is not text has neither. `before` is the hash of the last build.
 */
export function extractFromDisk({ rel, abs, size, mtimeMs, isLuau, before }, { readStamp, countWords }) {
    const result = { rel, size, mtimeMs, hash: "", nodes: [], rawEdges: [] };
    let source;
    try { source = readSourceFileUncached(abs); }
    catch (error) { return { ...result, error: `${rel}: ${error.message}` }; }
    if (source === null) return { ...result, hash: `skip:${size}:${mtimeMs}` };
    result.hash = contentHash(source);
    const failed = AGAIN + result.hash === before ? result.hash : AGAIN + result.hash;
    try {
        const shared = readStamp ? readAstCasEntry({ stamp: readStamp, relPath: rel, hash: result.hash, isLuau }) : null;
        const { nodes, rawEdges, warning } = shared ?? extractAnyFile(rel, source, { hash: result.hash, isLuau }) ?? result;
        return { ...result, nodes, rawEdges, isShared: Boolean(shared), ...(warning ? { warning, hash: failed } : {}), ...(countWords ? { words: wordsOfFile(nodes, source) } : {}) };
    } catch (error) { return { ...result, hash: failed, error: `${rel}: parse failed — ${error.message}` }; }
}
