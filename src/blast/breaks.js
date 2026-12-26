/** What an edit broke in other files, by its cause, for the notes after an edit, the check at the end of a turn, and the reports. */
import { extname, join, posix } from "node:path";
import { areGrammarsLoaded, warmGrammars } from "../graph/grammars.js";
import { readKnownFiles } from "../graph/extract-cache.js";
import { reachable } from "../graph/languages.js";
import { openSqliteStore } from "../storage/sqlite-store.js";
import { notChecked } from "../util/confidence.js";
import { tryFsCall } from "../util/fs.js";
import { contextDirFor, isTestPath } from "../util/paths.js";
import { truncateUtf8Bytes } from "../util/truncate.js";
import { readSourceFileUncached } from "../util/read-cache.js";
import { AllNow, findBrokenUses, readEdit, readUsersOf } from "./broken-uses.js";
import { readPreImageFilesBatch } from "./diff.js";
import { Project } from "./project.js";

/** The files, and one of each kind that can use them. */
function filesToRead({ root, file }) {
    const store = openSqliteStore(contextDirFor(root), { create: false, readOnly: true }), known = store && readKnownFiles(store);
    const kinds = known ? new Map([...known.keys()].map((path) => [extname(path), path])) : new Map();
    return known ? [file, ...[...kinds.values()].filter((user) => reachable(user, file))] : [];
}

/** Runs `then` when the grammars to check edits of these files are loaded: at once if they are, otherwise as a promise. */
export function whenReady(edits, then) {
    const paths = [...new Set(edits.flatMap(filesToRead))];
    return areGrammarsLoaded(paths) ? then() : warmGrammars(paths).then(then);
}

/** What an edit broke, by its cause, as `{ symbol, reason, file, callers: [{ file, line }] }`, with the number of `unchecked` files when there are too many. */
export function breaksOf(edit, options) {
    if (!edit) return [];
    const causes = new Map(), file = edit.path;
    for (const { symbol, reason, ...caller } of findBrokenUses(edit, options)) {
        const cause = `${symbol} ${reason}`, place = { file: caller.file, line: caller.line };
        if (!causes.has(cause)) causes.set(cause, { symbol, reason, file, callers: [], ...(edit.project.unchecked && { unchecked: edit.project.unchecked }) });
        const { callers } = causes.get(cause);
        if (!callers.some((one) => one.file === place.file && one.line === place.line)) callers.push(place);
    }
    for (const { callers } of causes.values()) callers.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
    return [...causes.values()];
}

/** The same for an edit by its texts. */
export const findBreaks = (root, file, beforeText, afterText, options) => breaksOf(readEdit(root, file, beforeText, afterText), options);

/** Whether a module can be a folder now, with this file for what it offers: `store/index.ts` for `store.ts`. */
const isFolderOf = (path, file) => posix.dirname(file) === path.replace(/\.\w+$/, "") && /^(?:index|__init__|mod|init)\./.test(posix.basename(file));

/** How long the check of a git diff can take, in milliseconds. A command has to answer within 15 seconds. */
const TIME_LIMIT = 6000;

/**
 * What the changes of a git diff broke, by its cause, as `{ breaks, unchecked }`. `unchecked` are the files that a very large diff had no time
 * for. `before` can give the old texts by path. With `postRef`, the new ones come from there and not from the disk.
 */
export function findDiffBreaks(root, changed, { baseRef = null, before = null, postRef = null } = {}) {
    const files = changed.filter(({ path, status }) => path && status !== "added").sort((a, b) => isTestPath(a.path) - isTestPath(b.path));
    const old = before ?? readPreImageFilesBatch(root, baseRef || "HEAD", files.map(({ path, oldPath }) => oldPath ?? path));
    const now = postRef ? readPreImageFilesBatch(root, postRef, files.map(({ path }) => path)) : null;
    const textOf = (path) => (now ? now.get(path) : tryFsCall(null, () => readSourceFileUncached(join(root, path)))) ?? "";
    const options = { edited: changed.map(({ path }) => path), isIndexed: true }, project = Project.open(root);
    const edits = [], unchecked = new Set(), end = performance.now() + TIME_LIMIT;
    for (const { path, oldPath, status } of files) {
        const beforeText = old.get(oldPath ?? path), text = status === "deleted" ? "" : textOf(path);
        if (!beforeText || (!text && status !== "deleted") || (text === beforeText && !oldPath)) continue;
        const add = (file, now) => {
            if (performance.now() > end) { unchecked.add(path); return; }
            const edit = readEdit(root, file, beforeText, now, project?.again);
            if (edit) readUsersOf(edit, options);
            if (edit?.names.size) edits.push({ ...edit, from: path });
        };
        const gone = oldPath ?? (status === "deleted" ? path : null), folder = gone && changed.find((one) => one.path && isFolderOf(gone, one.path))?.path;
        if (folder) add(folder, textOf(folder));
        else {
            if (oldPath) add(oldPath, "");
            add(path, text);
        }
    }
    const allNow = edits.length > 1 ? new AllNow(edits, project.options) : null;
    const breaks = edits.flatMap((edit) => {
        if (performance.now() <= end) return breaksOf(edit, { ...options, allNow });
        unchecked.add(edit.from);
        return [];
    });
    return { breaks, unchecked: [...unchecked] };
}

/** One line for each cause, with as many places as fit. */
export function formatBreaks(breaks, { maxBytes = 420 } = {}) {
    const lines = [];
    let left = maxBytes;
    for (const { symbol, reason, callers, unchecked } of breaks) {
        const places = callers.map(({ file, line }) => `${file}:L${line}`);
        const moreThan = (count) => (count < places.length ? ` and ${places.length - count} more` : "") + notChecked(unchecked);
        const withPlaces = (count) => `⚠ contract break: ${symbol} ${reason} -> ${places.slice(0, count).join(", ")}${moreThan(count)}`;
        let count = places.length;
        while (count > 1 && Buffer.byteLength(withPlaces(count)) > left) count--;
        const line = truncateUtf8Bytes(withPlaces(count), maxBytes);
        if (lines.length && Buffer.byteLength(line) > left) break;
        lines.push(line);
        left -= Buffer.byteLength(line) + 1;
    }
    if (lines.length < breaks.length) lines.push(`⚠ ${breaks.length - lines.length} more: run plexer blast --diff`);
    return lines.join("\n") || null;
}
