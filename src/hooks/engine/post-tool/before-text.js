/**
 * What an edit changed: its replacement chunks, and the file's text before the edit.
 */
import { execFileSync } from "node:child_process";

const GIT_TIMEOUT_MS = 1500;
const MAX_BEFORE_BYTES = 2 * 1024 * 1024;

export function extractEditChunks(toolArgs) {
    if (!toolArgs || typeof toolArgs !== "object") return [];
    const chunks = [];
    const push = (o, n, sl = 0, all = false) => {
        if (typeof o !== "string" && typeof n !== "string") return;
        chunks.push({
            oldText: String(o ?? ""),
            newText: String(n ?? ""),
            startLine: Number(sl) || 0,
            ...(all === true ? { replaceAll: true } : {}),
        });
    };
    for (const e of toolArgs.Edits ?? [])
        push(e?.Target ?? e?.TargetContent, e?.Replacement ?? e?.ReplacementContent, e?.StartLine);
    for (const c of toolArgs.ReplacementChunks ?? []) push(c?.TargetContent, c?.ReplacementContent, c?.StartLine);
    for (const e of toolArgs.edits ?? [])
        push(e?.old_string ?? e?.old_str, e?.new_string ?? e?.new_str, e?.start_line, e?.replace_all);
    if (!chunks.length) {
        const o = toolArgs.Target ?? toolArgs.TargetContent ?? toolArgs.old_string ?? toolArgs.old_str;
        const n = toolArgs.Replacement ?? toolArgs.ReplacementContent ?? toolArgs.new_string ?? toolArgs.new_str;
        if (o !== undefined || n !== undefined)
            push(o, n, toolArgs.StartLine ?? toolArgs.start_line ?? 0, toolArgs.replace_all);
    }
    if (!chunks.length && typeof toolArgs.patch === "string") {
        const oldL = [],
            newL = [];
        let sl = 0;
        for (const line of toolArgs.patch.split("\n")) {
            const hm = /^@@\s+-(\d+)/.exec(line);
            if (hm && !sl) {
                sl = Number(hm[1]);
                continue;
            }
            if (line.startsWith("---") || line.startsWith("+++")) continue;
            if (line.startsWith("-")) oldL.push(line.slice(1));
            else if (line.startsWith("+")) newL.push(line.slice(1));
        }
        if (oldL.length || newL.length)
            chunks.push({ oldText: oldL.join("\n"), newText: newL.join("\n"), startLine: sl });
    }
    return chunks;
}

export function diffChunkLines(oldText, newText) {
    const oldLines = oldText.split(/\r?\n/),
        newLines = newText.split(/\r?\n/);
    let prefixLen = 0,
        oldEnd = oldLines.length,
        newEnd = newLines.length;
    while (prefixLen < oldLines.length && prefixLen < newLines.length && oldLines[prefixLen] === newLines[prefixLen])
        prefixLen++;
    while (oldEnd > prefixLen && newEnd > prefixLen && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
        oldEnd--;
        newEnd--;
    }
    return {
        oldLines,
        newLines,
        prefixLen,
        suffixLen: oldLines.length - oldEnd,
        changedOld: oldLines.slice(prefixLen, oldEnd),
        changedNew: newLines.slice(prefixLen, newEnd),
    };
}

function chunkFromTexts(before, after) {
    const { prefixLen, changedOld, changedNew } = diffChunkLines(before, after);
    return { oldText: changedOld.join("\n"), newText: changedNew.join("\n"), startLine: prefixLen + 1 };
}

function occurrences(text, needle) {
    const out = [];
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) out.push(at);
    return out;
}

function lineOffset(text, line) {
    let at = 0;
    for (let n = 1; n < line; n++) {
        const next = text.indexOf("\n", at);
        if (next < 0) break;
        at = next + 1;
    }
    return at;
}

/** Undo one chunk. Null when several places could be the edited one. */
function undoChunk(text, { oldText, newText, startLine, replaceAll }) {
    const places = occurrences(text, newText);
    if (!places.length) return null;
    if (replaceAll) return text.split(newText).join(oldText);
    const undoAt = (at) => text.slice(0, at) + oldText + text.slice(at + newText.length);
    if (startLine > 0) {
        const wanted = lineOffset(text, startLine);
        return undoAt(places.reduce((best, at) => (Math.abs(at - wanted) < Math.abs(best - wanted) ? at : best)));
    }
    if (places.length === 1) return undoAt(places[0]);
    // Edit tools require the old text to be unique, so where it still occurs, the edit was at that very place.
    const left = oldText ? text.indexOf(oldText) : -1;
    if (left < 0) return null;
    const possible = places
        .filter((at) => at < left + oldText.length && left < at + newText.length)
        .map(undoAt)
        .filter((before) => occurrences(before, oldText).length === 1);
    return possible.length === 1 ? possible[0] : null;
}

function undoChunks(after, chunks) {
    let text = after,
        exact = true;
    for (const chunk of chunks.slice().reverse()) {
        if (chunk.newText) {
            text = undoChunk(text, chunk);
            if (text === null) return null;
        } else {
            // A deletion leaves no trace of where it was. Its text still shows which declarations went away.
            text = `${text}\n${chunk.oldText}`;
            exact = false;
        }
    }
    return { text, exact };
}

function readCommitted(repoRoot, rel) {
    try {
        return execFileSync("git", ["cat-file", "blob", `HEAD:./${rel}`], {
            cwd: repoRoot,
            encoding: "utf8",
            timeout: GIT_TIMEOUT_MS,
            maxBuffer: MAX_BEFORE_BYTES,
            stdio: ["ignore", "pipe", "ignore"],
        });
    } catch {
        return null;
    }
}

/**
 * The file's text before an edit, from the best source available:
 * the original the host sent, the edit undone, or the last commit.
 * `exact` is false when only the set of removed lines is right, not their position.
 * `sinceCommit` is true when the text may be older than this one edit. `committed` is its text there, if known.
 */
export function resolveEdit({ repoRoot, rel, afterText, chunks, originalText = null, isNewFile = false, committed }) {
    const none = { chunks, beforeText: null, exact: false, noOp: false, sinceCommit: false };
    const found = (beforeText, extra = {}) => ({
        ...none,
        beforeText,
        exact: true,
        noOp: beforeText === afterText,
        chunks: chunks.length && !chunks.some((c) => c.replaceAll) ? chunks : [chunkFromTexts(beforeText, afterText)],
        ...extra,
    });
    if (!afterText) return none;
    if (typeof originalText === "string") return found(originalText.replace(/\r\n/g, "\n"));
    const changed = chunks.filter((c) => c.oldText !== c.newText);
    if (chunks.length && !changed.length) return { ...none, beforeText: afterText, exact: true, noOp: true };
    const undone = changed.length ? undoChunks(afterText, changed) : null;
    if (undone) return found(undone.text, undone.exact ? {} : { exact: false, chunks });
    const old = isNewFile ? null : (committed ?? readCommitted(repoRoot, rel));
    return old === null ? none : found(old.replace(/\r\n/g, "\n"), { sinceCommit: true });
}
