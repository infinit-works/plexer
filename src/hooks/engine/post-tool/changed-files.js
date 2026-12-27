/**
 * Which files a shell command changed. The time and the list of indexed files are noted before the command, and the
 * files are looked at after it, so it does not matter how the command changed them.
 */
import { createHash } from "node:crypto";
import { readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readFingerprint } from "../../../graph/fingerprint.js";
import { readJson, tryFsCall } from "../../../util/fs.js";
import { contextDirFor } from "../../../util/paths.js";
import { agyTempDir, cacheDir } from "../../../util/state.js";

const PREFIX = "plexer-command-";
const KEEP_NOTE_MS = 24 * 60 * 60 * 1000;

const noteFile = (sid, input) => {
    const key = createHash("sha256").update(JSON.stringify([sid, input?.tool_use_id]));
    return join(agyTempDir(), `${PREFIX}${key.digest("hex").slice(0, 32)}.json`);
};

function indexedFiles(root) {
    const print = readFingerprint(contextDirFor(root));
    return print ? [...Object.keys(print.files), ...Object.keys(print.artifacts ?? {})] : [];
}

/** When a file changed last, by a time that no program can set. Null when there is none. */
function changeTime(path) {
    const stat = tryFsCall({ ctimeMs: 0 }, () => statSync(path, { throwIfNoEntry: false }));
    return stat ? stat.ctimeMs : null;
}

/** The time now on the disk of the project, whose clock may differ from this one. */
function timeAt(root) {
    const clock = join(cacheDir(root), "clock");
    return tryFsCall(Date.now(), () => {
        writeFileSync(clock, "\n");
        return changeTime(clock);
    });
}

function writeNote(file, root, running) {
    const files = indexedFiles(root).filter((rel) => changeTime(join(root, rel)) !== null);
    writeFileSync(file, JSON.stringify({ root, start: timeAt(root), files, running }));
}

/**
 * Call before a shell command. Commands that overlap and have no id share a note, which then keeps the time of the
 * first one.
 */
export function noteCommand(root, sid, input) {
    tryFsCall(null, () => {
        const file = noteFile(sid, input),
            running = input?.tool_use_id ? 0 : (readJson(file)?.running ?? 0);
        if (running) writeFileSync(file, JSON.stringify({ ...readJson(file), running: running + 1 }));
        else writeNote(file, root, 1);
    });
}

/**
 * Call after the command: the project, its files that changed since then, and those that are gone. When that is none,
 * it looks in the project that the command ended in, if that is another one.
 */
export function changesOfCommand(sid, input, endRoot) {
    const file = noteFile(sid, input),
        note = readJson(file);
    if (!note?.files) return null;
    tryFsCall(null, () => (note.running > 1 ? writeNote(file, note.root, note.running - 1) : rmSync(file)));
    const isSince = (time) => time !== null && time >= note.start;
    const look = (root, files, isGone) => {
        const changed = [],
            gone = [];
        for (const rel of new Set(files)) {
            const time = changeTime(join(root, rel));
            if (time === null) isGone(rel) && gone.push(rel);
            else if (isSince(time)) changed.push(rel);
        }
        return changed.length || gone.length ? { root, changed, gone } : null;
    };
    const found = look(note.root, note.files, () => true);
    if (found || endRoot === note.root) return found;
    return look(endRoot, indexedFiles(endRoot), (rel) => isSince(changeTime(dirname(join(endRoot, rel)))));
}

/** Removes what is left of commands that were refused or stopped long ago. */
export function forgetCommands() {
    tryFsCall(null, () => {
        const dir = agyTempDir({ create: false });
        for (const name of readdirSync(dir)) {
            const file = join(dir, name);
            if (name.startsWith(PREFIX) && Date.now() - (changeTime(file) ?? 0) > KEEP_NOTE_MS)
                rmSync(file, { force: true });
        }
    });
}
