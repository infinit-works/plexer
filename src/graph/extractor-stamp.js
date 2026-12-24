import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, extname, join } from "node:path";
import { readPackageVersion } from "../util/cli-meta.js";
import { SQLITE_SCHEMA_VERSION } from "../storage/sqlite-store.js";

export function pruneSidecars(cacheDir, prefix, keep = 2) {
    try {
        const entries = readdirSync(cacheDir);
        for (const suffix of [".json", ".delta.jsonl"]) {
            const mine = entries
                .filter((f) => f.startsWith(`${prefix}.`) && f.endsWith(suffix))
                .map((f) => { const full = join(cacheDir, f); return { full, mtimeMs: statSync(full).mtimeMs }; })
                .sort((a, b) => b.mtimeMs - a.mtimeMs);
            for (const f of mine.slice(keep)) rmSync(f.full, { force: true });
        }
    } catch { /* non-critical */ }
}

let memoizedStamp;
export function extractorStamp() {
    if (memoizedStamp === undefined) memoizedStamp = computeStamp();
    return memoizedStamp;
}

function hashDirEntries(h, dir, prefix, filter) {
    try {
        for (const f of readdirSync(dir).filter(filter).sort()) {
            const st = statSync(join(dir, f));
            h.update(`${prefix}${f}\0${st.size}\0${st.mtimeMs}\n`);
        }
    } catch { /* optional dir absent */ }
}

function computeStamp() {
    try {
        const self = fileURLToPath(import.meta.url);
        const dir = dirname(self), ext = extname(self), v = readPackageVersion(import.meta.url) ?? "";
        // Invalidate entries written after worker encoding stripped the search bodies.
        const stamp = `${v}\0schema:${SQLITE_SCHEMA_VERSION}\0extract:2`;
        if (!existsSync(join(dir, "..", "..", ".git"))) {
            return createHash("sha256").update(stamp).digest("hex").slice(0, 16);
        }
        const files = readdirSync(dir).filter((f) => f.endsWith(ext)).sort();
        if (!files.length) return v ? `v${v}-s${SQLITE_SCHEMA_VERSION}` : null;
        const h = createHash("sha256");
        h.update(stamp + "\n");
        hashDirEntries(h, dir, "", (f) => f.endsWith(ext));
        hashDirEntries(h, join(dir, "queries"), "queries/", (f) => f.endsWith(".scm"));
        for (const sub of ["extract", "breadth", "luau", "resolve"]) {
            hashDirEntries(h, join(dir, sub), `${sub}/`, (f) => f.endsWith(".js") || (ext && f.endsWith(ext)));
        }
        hashDirEntries(h, join(dir, "..", "..", "grammars"), "grammars/", (f) => f.endsWith(".wasm"));
        try {
            const st = statSync(join(dir, "..", "util", ext && ext !== ".js" ? `id${ext}` : "id.js"));
            h.update(`util/id.js\0${st.size}\0${st.mtimeMs}\n`);
        } catch { /* optional */ }
        return h.digest("hex").slice(0, 16);
    } catch (err) {
        if (err && typeof err === "object" && "code" in err) return null;
        return null;
    }
}
