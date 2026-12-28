/** Extraction by file name, for every supported language. */
import { wordsOfFile } from "../ask/words.js";
import { computeFileShingles, encodeRawEdges } from "../storage/sqlite-store.js";
import { contentHash } from "../util/id.js";
import { readSourceFileUncached } from "../util/read-cache.js";
import { readAstCasEntry } from "./ast-cas.js";
import { MAX_ARTIFACT_BYTES } from "./artifact-shared.js";
import { mentionsIn } from "./code-mentions.js";
import { extractContainer } from "./container.js";
import { extractFile } from "./extract.js";
import { depthTree } from "./extract/core.js";
import { extractGeneric, genericTree } from "./generic.js";
import { containerLangOf, genericLangOf, languageOf } from "../util/languages.js";
import { getCachedExtraction, isKeepingLastTrees, putCachedExtraction } from "./last-trees.js";

const MIN_CACHE_SOURCE_LEN = 2_000;

/**
 * The nodes and raw edges of a file, or null when no grammar covers it. With `isLuau`, a `.lua` file is Luau. `onTree`
 * gets the syntax tree.
 */
export function extractAnyFile(path, source, { hash, isLuau, onTree } = {}) {
    const canCache = isKeepingLastTrees() && typeof source === "string" && source.length >= MIN_CACHE_SOURCE_LEN;
    const cacheKey = canCache ? `${path}\0${isLuau ? "1" : "0"}\0${hash ?? ""}\0${source}` : null;
    if (cacheKey) {
        const hit = getCachedExtraction(cacheKey);
        if (hit) {
            if (hit.tree) onTree?.(hit.tree);
            return { nodes: hit.nodes.slice(), rawEdges: hit.rawEdges.slice() };
        }
    }
    let capturedTree = null;
    const forwardTree = canCache
        ? (tree) => {
              capturedTree = tree;
              onTree?.(tree);
          }
        : onTree;
    let res = null;
    if (containerLangOf(path)) res = extractContainer(path, source);
    else if (languageOf(path))
        res = extractFile(path, source, languageOf(path), { bodyHash: hash, onTree: forwardTree });
    else if (genericLangOf(path))
        res = extractGeneric(path, source, genericLangOf(path).name, { luauMode: isLuau, onTree: forwardTree });
    if (cacheKey && res && !res.warning && res.nodes?.length > 0) {
        putCachedExtraction(cacheKey, {
            nodes: res.nodes.slice(),
            rawEdges: res.rawEdges.slice(),
            tree: capturedTree,
        });
    }
    return res;
}

/** The syntax tree of a file whose grammar is loaded, or null. */
export const syntaxTree = (path, source) =>
    containerLangOf(path) ? null : languageOf(path) ? depthTree(path, source) : genericTree(path, source);

/**
 * Starts the hash of a file that did not go well, as after a timeout on a busy machine. The next build tries it once
 * more.
 */
export const AGAIN = "again:";

/**
 * Reads and extracts a file for the index. `isShared` says that another checkout already did it. A file that can't be
 * read or parsed has an `error` instead of definitions, and one that is not text has neither. `before` is the hash of
 * the last build.
 */
export function extractFromDisk(
    { rel, abs, size, mtimeMs, isLuau, before },
    { readStamp, countWords, computeShingles, preEncodeRawEdges },
) {
    const result = { rel, size, mtimeMs, hash: "", nodes: [], rawEdges: [] };
    let source;
    try {
        source = readSourceFileUncached(abs);
    } catch (error) {
        return { ...result, error: `${rel}: ${error.message}` };
    }
    if (source === null) return { ...result, hash: `skip:${size}:${mtimeMs}` };
    result.hash = contentHash(source);
    const failed = AGAIN + result.hash === before ? result.hash : AGAIN + result.hash;
    try {
        const shared = readStamp
            ? readAstCasEntry({ stamp: readStamp, relPath: rel, hash: result.hash, isLuau })
            : null;
        const { nodes, rawEdges, warning } =
            shared ?? extractAnyFile(rel, source, { hash: result.hash, isLuau }) ?? result;
        const mentions = shared || !nodes.length || size > MAX_ARTIFACT_BYTES ? null : mentionsIn(rel, source);
        if (mentions) rawEdges.push({ file: rel, mentions });
        return {
            ...result,
            nodes,
            rawEdges,
            isShared: Boolean(shared),
            ...(warning ? { warning, hash: failed } : {}),
            ...(countWords ? { words: wordsOfFile(nodes, source) } : {}),
            ...(computeShingles ? { shingles: computeFileShingles(source, nodes) } : {}),
            ...(preEncodeRawEdges ? { encodedRawEdges: encodeRawEdges(rawEdges) } : {}),
        };
    } catch (error) {
        return { ...result, hash: failed, error: `${rel}: parse failed — ${error.message}` };
    }
}
