import { lstatSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { tryRmSync, readJson } from "./fs.js";
import { contentHash } from "./id.js";
import { isLexicallyWithin } from "./paths.js";
import { writeJsonAtomic } from "./state.js";

const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
const manifestPath = (out) => join(out, ".cache", "plexer-cards.json");

export function readCardManifest(out) {
    if (stat(join(out, ".cache"))?.isSymbolicLink() || stat(manifestPath(out))?.isSymbolicLink()) {
        throw new Error("Refusing symlinked card manifest");
    }
    const manifest = readJson(manifestPath(out));
    if (manifest?.version !== 1 || !manifest.cards || typeof manifest.cards !== "object") return new Map();
    return new Map(Object.entries(manifest.cards));
}

export function canWriteCard(out, file, hash) {
    const absOut = resolve(out);
    const absFile = resolve(file);
    if (!isLexicallyWithin(absOut, absFile, { allowEqual: false })) return false;
    const rel = relative(absOut, absFile);
    if (!rel.endsWith(".md") || rel.split(sep).some((part) => part.startsWith("."))) return false;
    for (let d = dirname(absFile); d !== dirname(d) && relative(absOut, d); d = dirname(d)) {
        const dir = stat(d);
        if (dir && !dir.isDirectory()) return false;
    }
    const existing = stat(absFile);
    return (
        !existing || (existing.isFile() && existing.nlink === 1 && hash && contentHash(readFileSync(absFile)) === hash)
    );
}

export function updateCardManifest(out, previous, current) {
    const absOut = resolve(out);
    let pruned = 0;
    for (const [rel, hash] of previous) {
        if (current.has(rel)) continue;
        const file = resolve(absOut, rel);
        if (!canWriteCard(absOut, file, hash) || !stat(file)) continue;
        unlinkSync(file);
        pruned++;
        for (let d = dirname(file); d !== dirname(d) && relative(absOut, d); d = dirname(d)) {
            try {
                rmdirSync(d);
            } catch (err) {
                if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(err.code)) throw err;
                break;
            }
        }
    }
    if (current.size) writeJsonAtomic(manifestPath(absOut), { version: 1, cards: Object.fromEntries(current) });
    else if (previous.size) tryRmSync(manifestPath(absOut), { force: true });
    return pruned;
}
