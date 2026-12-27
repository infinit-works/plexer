/**
 * Which files a shell command changed. The time and the list of indexed files are noted before the command, and the
 * files are looked at after it, so it does not matter how the command changed them.
 */
import { createHash } from "node:crypto";
import { readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readFingerprint } from "../../../graph/fingerprint.js";
import { readJson, tryFsCall } from "../../../util/fs.js";
import { contextDirFor } from "../../../util/paths.js";
import { agyTempDir, cacheDir } from "../../../util/state.js";

const digest = (text) => createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
const prefixOf = (sid) => `plexer-command-${digest(sid)}-`;
const noteFile = (sid, input) =>
    join(agyTempDir(), `${prefixOf(sid)}${digest(input?.tool_use_id ?? input?.stepIdx ?? "")}.json`);

/** Call before a shell command. The time comes from the project's own disk, whose clock may differ from this one. */
export function noteCommand(root, sid, input) {
    const print = readFingerprint(contextDirFor(root));
    if (!print) return;
    tryFsCall(null, () => {
        const clock = join(cacheDir(root), "clock");
        writeFileSync(clock, "\n");
        const files = [...Object.keys(print.files), ...Object.keys(print.artifacts ?? {})];
        writeFileSync(noteFile(sid, input), JSON.stringify({ root, start: statSync(clock).ctimeMs, files }));
    });
}

/** Call after the command: the project, its files that changed since then, and those that are gone. */
export function changesOfCommand(sid, input) {
    const file = noteFile(sid, input),
        note = readJson(file);
    if (!note?.files) return null;
    rmSync(file, { force: true });
    const changed = [],
        gone = [];
    for (const rel of new Set(note.files)) {
        const stat = tryFsCall({}, () => statSync(join(note.root, rel), { throwIfNoEntry: false }));
        if (!stat) gone.push(rel);
        // Unlike the time of the last write, a program cannot set this one.
        else if (stat.ctimeMs >= note.start) changed.push(rel);
    }
    return changed.length || gone.length ? { root: note.root, changed, gone } : null;
}

/** Removes what is left of commands that were refused or stopped. */
export function forgetCommands(sid) {
    tryFsCall(null, () => {
        const dir = agyTempDir({ create: false });
        for (const name of readdirSync(dir))
            if (name.startsWith(prefixOf(sid))) rmSync(join(dir, name), { force: true });
    });
}
