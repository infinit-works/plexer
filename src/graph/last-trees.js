/** Parses the next version of a file from the tree of the last one, in a process that sees many edits. */
import { parseTreeWithTimeout } from "./parse-timeout.js";

/** A shorter text, such as the arguments of a macro, is parsed again in no time. */
const MIN_TEXT = 2_000,
    MAX_TREES = 4,
    MAX_EXTRACTIONS = 6;
/** The last trees as `{ parser, text, tree }`, the newest first. Null in a process that reads each file once. */
let kept = null;
/** Cached completed `extractAnyFile` results for large files in a long-lived process (daemon). */
let extractions = null;

export const keepLastTrees = () => {
    kept ??= [];
    extractions ??= new Map();
};

export function getCachedExtraction(key) {
    if (!extractions) return null;
    const hit = extractions.get(key);
    if (!hit) return null;
    extractions.delete(key);
    extractions.set(key, hit);
    return hit;
}

export function putCachedExtraction(key, value) {
    if (!extractions) return;
    extractions.delete(key);
    if (extractions.size >= MAX_EXTRACTIONS) extractions.delete(extractions.keys().next().value);
    extractions.set(key, value);
}

export const isKeepingLastTrees = () => kept !== null;

/** What differs between two texts, as `Tree.edit` takes it. */
function editBetween(old, text) {
    const shorter = Math.min(old.length, text.length);
    let start = 0,
        end = 0;
    while (start < shorter && old.charCodeAt(start) === text.charCodeAt(start)) start++;
    while (end < shorter - start && old.charCodeAt(old.length - 1 - end) === text.charCodeAt(text.length - 1 - end))
        end++;
    return { startIndex: start, oldEndIndex: old.length - end, newEndIndex: text.length - end };
}

function positionAt(text, index) {
    let row = 0,
        lineStart = 0;
    for (let at = text.indexOf("\n"); at >= 0 && at < index; at = text.indexOf("\n", at + 1)) {
        row++;
        lineStart = at + 1;
    }
    return { row, column: index - lineStart };
}

/**
 * The tree of a text that differs in one place from one of the last texts. Null when there is none, or when the tree
 * has an error: only then it can differ from a new one.
 */
function parseFromLast(parser, text) {
    const near = kept
        .filter((one) => one.parser === parser)
        .map((one) => ({ ...one, edit: editBetween(one.text, text) }))
        .find(({ edit }) => edit.newEndIndex - edit.startIndex < text.length / 2);
    if (!near) return null;
    const { edit, tree } = near,
        old = tree.copy();
    old.edit({
        ...edit,
        startPosition: positionAt(near.text, edit.startIndex),
        oldEndPosition: positionAt(near.text, edit.oldEndIndex),
        newEndPosition: positionAt(text, edit.newEndIndex),
    });
    const next = parseTreeWithTimeout(parser, text, old).tree;
    old.delete();
    if (!next?.rootNode.hasError) return next;
    next.delete();
    return null;
}

/** `{ tree, timedOut }`, with `timeoutMs` after a timeout. The caller deletes the tree. */
export function parseTree(parser, text) {
    if (!kept || text.length < MIN_TEXT) return parseTreeWithTimeout(parser, text);
    const known = kept.findIndex((one) => one.parser === parser && one.text === text);
    if (known >= 0) {
        kept.unshift(...kept.splice(known, 1));
        return { tree: kept[0].tree.copy(), timedOut: false };
    }
    const tree = parseFromLast(parser, text),
        result = tree ? { tree, timedOut: false } : parseTreeWithTimeout(parser, text);
    if (!result.tree) return result;
    kept.unshift({ parser, text, tree: result.tree.copy() });
    for (const { tree: oldest } of kept.splice(MAX_TREES)) oldest.delete();
    return result;
}
