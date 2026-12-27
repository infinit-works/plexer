import assert from "node:assert/strict";
import {
    appendFileSync,
    cpSync,
    existsSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import {
    computeExtractorStamp,
    EXTRACTOR_DIRS,
    EXTRACTOR_FILES,
    extractorStamp,
    NOT_EXTRACTOR_FILES,
} from "../../src/graph/extractor-stamp.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const SRC = join(ROOT, "src");
const IMPORT_RE = /(?:from\s+|import\s*\(\s*|import\s+|new URL\(\s*|require\(\s*)["'](\.[^"']+)["']/g;

/** Every local file the build can load: static and dynamic imports, plus worker and data URLs. */
function buildImports() {
    const found = new Set(),
        pending = ["graph/build.js", "graph/extract-worker.js"];
    while (pending.length) {
        const file = pending.pop();
        if (found.has(file)) continue;
        found.add(file);
        if (NOT_EXTRACTOR_FILES.has(file) || !file.endsWith(".js")) continue;
        for (const [, target] of readFileSync(join(SRC, file), "utf8").matchAll(IMPORT_RE)) {
            const path = resolve(SRC, dirname(file), target);
            if (/\.\w+$/.test(target) && existsSync(path)) pending.push(relative(SRC, path).replaceAll("\\", "/"));
        }
    }
    return found;
}

test("the stamp covers everything the index build imports", () => {
    const covered = new Set([...EXTRACTOR_FILES, ...NOT_EXTRACTOR_FILES.keys()]);
    const imports = buildImports();
    assert.ok(imports.size > 80, `the import walk found only ${imports.size} files`);
    const missing = [...imports].filter((f) => !covered.has(f) && !EXTRACTOR_DIRS.includes(dirname(f)));
    assert.deepEqual(missing, [], "add these to EXTRACTOR_FILES in src/graph/extractor-stamp.js");
    assert.deepEqual(
        [...covered].filter((f) => !imports.has(f)),
        [],
        "the build no longer imports these",
    );
    for (const dir of EXTRACTOR_DIRS) assert.ok(readdirSync(join(SRC, dir)).length, dir);
});

test("only changes that affect indexing change the stamp", (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "plexer-stamp-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    for (const dir of ["src", "grammars"]) cpSync(join(ROOT, dir), join(tmp, dir), { recursive: true });
    const src = join(tmp, "src"),
        stamp = (opts) => computeExtractorStamp({ src, ...opts });
    const original = stamp();
    assert.match(original, /^[0-9a-f]{16}$/);
    assert.equal(original, extractorStamp());

    writeFileSync(join(tmp, "package.json"), JSON.stringify({ version: "99.0.0" }));
    for (const f of [...EXTRACTOR_FILES, "graph/explore.js"]) utimesSync(join(src, f), 1, 1);
    for (const f of ["graph/explore.js", "graph/refresh.js", "hooks/engine/prompt.js", "util/session.js"])
        appendFileSync(join(src, f), "\n// changed\n");
    assert.equal(stamp(), original, "a release, file times, and unrelated code keep existing indexes");

    assert.notEqual(stamp({ schema: "next" }), original);
    assert.notEqual(stamp({ parserVersion: () => "0.0.0" }), original);
    const inDirs = EXTRACTOR_DIRS.map((dir) => `${dir}/${readdirSync(join(src, dir))[0]}`);
    for (const f of [...EXTRACTOR_FILES, ...inDirs]) {
        const path = join(src, f),
            body = readFileSync(path);
        appendFileSync(path, "\n");
        assert.notEqual(stamp(), original, f);
        writeFileSync(path, body);
    }
    assert.equal(stamp(), original);
});
