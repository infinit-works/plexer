/**
 * What an edit broke in other files, by its cause, for the notes after an edit, the check at the end of a turn, and the
 * reports.
 */
import { readdirSync } from "node:fs";
import { extname, join, posix } from "node:path";
import { areGrammarsLoaded, warmGrammars } from "../graph/grammars.js";
import { readKnownFiles } from "../graph/extract-cache.js";
import { reachable } from "../util/languages.js";
import { openSqliteStore } from "../storage/sqlite-store.js";
import { tryFsCall } from "../util/fs.js";
import { contextDirFor, isTestPath } from "../util/paths.js";
import { truncateUtf8Bytes } from "../util/truncate.js";
import { readSourceFileUncached } from "../util/read-cache.js";
import { findBrokenUses, readEdit } from "./broken-uses.js";
import { readPreImageFilesBatch } from "./diff.js";
import { Project } from "./project.js";

/** The files, and one of each kind that can use them. */
function filesToRead({ root, file }) {
    const store = openSqliteStore(contextDirFor(root), { create: false, readOnly: true }),
        known = store && readKnownFiles(store);
    const kinds = known ? new Map([...known.keys()].map((path) => [extname(path), path])) : new Map();
    return known ? [file, ...[...kinds.values()].filter((user) => reachable(user, file))] : [];
}

/**
 * Runs `then` when the grammars to check edits of these files are loaded: at once if they are, otherwise as a promise.
 */
export function whenReady(edits, then) {
    // Which grammars a file needs goes by its ending.
    const kinds = new Map(edits.map((edit) => [`${edit.root}:${extname(edit.file)}`, edit]));
    const paths = [...new Set([...kinds.values()].flatMap(filesToRead))];
    return areGrammarsLoaded(paths) ? then() : warmGrammars(paths).then(then);
}

const SECONDARY_DIR_RE = /(?:^|\/)(?:examples?|benchmarks?|runtime-tests|perf-measures|samples?|demos?|docs?)\//;

function callerPriority(file) {
    if (SECONDARY_DIR_RE.test(file)) return 2;
    return isTestPath(file) ? 1 : 0;
}

/**
 * What an edit broke, by its cause, as `{ symbol, reason, file, callers: [{ file, line }] }`, with the number of
 * `unchecked` files when there are too many.
 */
export function breaksOf(edit, options) {
    if (!edit) return [];
    const causes = new Map(),
        file = edit.path;
    for (const { symbol, reason, ...caller } of findBrokenUses(edit, options)) {
        const cause = `${symbol} ${reason}`,
            place = { file: caller.file, line: caller.line };
        if (!causes.has(cause))
            causes.set(cause, {
                symbol,
                reason,
                file,
                callers: [],
                ...(edit.project.unchecked && { unchecked: edit.project.unchecked }),
            });
        const { callers } = causes.get(cause);
        if (!callers.some((one) => one.file === place.file && one.line === place.line)) callers.push(place);
    }
    for (const { callers } of causes.values())
        callers.sort((a, b) => {
            const p = callerPriority(a.file) - callerPriority(b.file);
            if (p !== 0) return p;
            return a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1;
        });
    return [...causes.values()];
}

/** The same for an edit by its texts. */
export const findBreaks = (root, file, beforeText, afterText, options) =>
    breaksOf(readEdit(root, file, beforeText, afterText), options);

/** Where others look for a module: `store` for `store.ts`, `store.tsx` and `store/index.ts`. */
const placeOf = (path) => path.replace(/(?:\/(?:index|__init__|mod|init))?\.\w+$/, "");

/** Tells for a file whether it can be there instead of one that is gone. */
const replaces = (gone) => (path) => path !== gone && placeOf(path) === placeOf(gone) && reachable(path, gone);

/** What a file broke that a command deleted or moved. When another file is in its place now, nothing is certain. */
export function findBreaksOfGone(root, file, beforeText, options) {
    const place = placeOf(file),
        folders = [posix.dirname(place), place];
    const near = folders.flatMap((folder) =>
        tryFsCall([], () => readdirSync(join(root, folder))).map((name) => posix.join(folder, name)),
    );
    return near.some(replaces(file)) ? [] : findBreaks(root, file, beforeText, "", options);
}

/** How long the check of a git diff can take, in milliseconds. A command has to answer within 15 seconds. */
const TIME_LIMIT = 6000;
/** In a larger diff, files that use other names than before are checked first, in case the time is not enough. */
const MANY_FILES = 50;

function hasSameNames(before, after) {
    const [old, now] = [before, after].map((text) => new Set(text.match(/[A-Za-z_$][\w$]*/g)));
    return old.symmetricDifference(now).size === 0;
}

/**
 * What the changes of a git diff broke, by its cause, as `{ breaks, unchecked }`. `unchecked` are the files that a very
 * large diff had no time for. `before` can give the old texts by path. With `postRef`, the new ones come from there and
 * not from the disk.
 */
export function findDiffBreaks(
    root,
    changed,
    { baseRef = null, before = null, postRef = null, limitMs = TIME_LIMIT } = {},
) {
    const files = changed
        .filter(({ path, status }) => path && status !== "added")
        .sort((a, b) => isTestPath(a.path) - isTestPath(b.path));
    const old =
        before ??
        readPreImageFilesBatch(
            root,
            baseRef || "HEAD",
            files.map(({ path, oldPath }) => oldPath ?? path),
        );
    const now = postRef
        ? readPreImageFilesBatch(
              root,
              postRef,
              files.map(({ path }) => path),
          )
        : null;
    const textOf = (path) =>
        (now ? now.get(path) : tryFsCall(null, () => readSourceFileUncached(join(root, path)))) ?? "";
    if (files.length > MANY_FILES) {
        const hasOtherNames = ({ path, oldPath }) => !hasSameNames(old.get(oldPath ?? path) ?? "", textOf(path));
        const first = new Set(files.filter(hasOtherNames));
        files.sort((a, b) => first.has(b) - first.has(a));
    }
    const options = { edited: changed.map(({ path }) => path), isIndexed: true },
        project = Project.open(root);
    const breaks = [],
        unchecked = [],
        end = performance.now() + limitMs;
    for (const { path, oldPath, status } of files) {
        const beforeText = old.get(oldPath ?? path),
            text = status === "deleted" ? "" : textOf(path);
        if (!beforeText || (!text && status !== "deleted") || (text === beforeText && !oldPath)) continue;
        if (performance.now() > end) {
            unchecked.push(path);
            continue;
        }
        const findIn = (file, now) => breaksOf(readEdit(root, file, beforeText, now, project?.again), options);
        const gone = oldPath ?? (status === "deleted" ? path : null),
            next =
                gone &&
                changed
                    .map((one) => one.path)
                    .filter(Boolean)
                    .find(replaces(gone));
        breaks.push(
            ...(next ? findIn(next, textOf(next)) : [...(oldPath ? findIn(oldPath, "") : []), ...findIn(path, text)]),
        );
    }
    return { breaks, unchecked };
}

/** What an edit broke and where, as `cost is gone -> buyer.js:L4, shop.js:L2`. */
export const describeBreak = ({ symbol, reason, callers, unchecked }) =>
    `${symbol} ${reason} -> ${callers.map(({ file, line }) => `${file}:L${line}`).join(", ")}${notChecked(unchecked)}`;

/** What to add when more files use something than a check reads. */
const notChecked = (count) => (count ? ` (${count} more files not checked)` : "");

export const uncheckedNote = (paths) =>
    `The diff is too large to check all of it for broken callers. Not checked: ${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ` and ${paths.length - 5} more` : ""}`;

/** Orders caller sites so each distinct file appears once before repeating extra lines in the same file. */
function distinctFilesFirst(callers) {
    const first = [],
        rest = [],
        seen = new Set();
    for (const caller of callers) {
        if (seen.has(caller.file)) rest.push(caller);
        else {
            seen.add(caller.file);
            first.push(caller);
        }
    }
    return [...first, ...rest];
}

/** One line for each cause, with as many places as fit. */
export function formatBreaks(breaks, { maxBytes = 420 } = {}) {
    const lines = [];
    let left = maxBytes;
    for (const { symbol, reason, callers, unchecked } of breaks) {
        const rawPlaces = callers.map(({ file, line }) => `${file}:L${line}`);
        const moreThan = (places, count) =>
            (count < places.length ? ` and ${places.length - count} more` : "") + notChecked(unchecked);
        const withPlaces = (places, count) =>
            `⚠ contract break: ${symbol} ${reason} -> ${places.slice(0, count).join(", ")}${moreThan(places, count)}`;
        const places =
            Buffer.byteLength(withPlaces(rawPlaces, rawPlaces.length)) <= left
                ? rawPlaces
                : distinctFilesFirst(callers).map(({ file, line }) => `${file}:L${line}`);
        let count = places.length;
        while (count > 1 && Buffer.byteLength(withPlaces(places, count)) > left) count--;
        const line = truncateUtf8Bytes(withPlaces(places, count), maxBytes);
        if (lines.length && Buffer.byteLength(line) > left) break;
        lines.push(line);
        left -= Buffer.byteLength(line) + 1;
    }
    if (lines.length < breaks.length) lines.push(`⚠ ${breaks.length - lines.length} more: run plexer blast --diff`);
    return lines.join("\n") || null;
}
