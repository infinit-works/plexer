import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contentHash } from "../../src/util/id.js";
import { readShardedCasJson, writeShardedCasJson } from "../../src/util/cas.js";

// Entries are in 256 folders, so this is 4 entries of 7 bytes in each.
const LIMITS = { maxBytes: 256 * 1000, maxEntries: 256 * 4 };

function tempDir(t) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-cas-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/** Writes entries to one folder, each a second older than the next. */
function fill(dir, count) {
    return Array.from({ length: count }, (_, i) => {
        const key = `aa${(i + 0x100).toString(16)}`,
            time = new Date(Date.now() - (count - i) * 1000);
        assert.equal(
            writeShardedCasJson(dir, key, () => ({ i }), LIMITS),
            true,
        );
        utimesSync(join(dir, "aa", `${key}.json`), time, time);
        return key;
    });
}

const kept = (dir, keys) => keys.map((key) => readShardedCasJson(dir, key)?.i).filter((i) => i !== undefined);

test("processes that each write one entry keep to the limits", (t) => {
    const dir = tempDir(t),
        keys = fill(dir, 6);
    const cas = new URL("../../src/util/cas.js", import.meta.url).href;
    execFileSync(process.execPath, [
        "--input-type=module",
        "-e",
        `import { writeShardedCasJson } from ${JSON.stringify(cas)}; writeShardedCasJson(${JSON.stringify(dir)}, "aa00", () => ({ i: 6 }), ${JSON.stringify(LIMITS)})`,
    ]);
    assert.deepEqual(kept(dir, [...keys, "aa00"]), [3, 4, 5, 6]);
});

test("the oldest entries go first, and one that is over the limit stays until the next", (t) => {
    const dir = tempDir(t),
        keys = fill(dir, 4);
    writeShardedCasJson(dir, "aa00", () => ({ i: 4 }), { ...LIMITS, maxBytes: 256 * 14 });
    assert.deepEqual(kept(dir, [...keys, "aa00"]), [3, 4]);
    writeShardedCasJson(dir, "aa01", () => ({ i: 5 }), { ...LIMITS, maxBytes: 256 });
    assert.deepEqual(kept(dir, [...keys, "aa00", "aa01"]), [5]);
});

test("a folder that can't be used is not an error", (t) => {
    const file = join(tempDir(t), "file");
    writeFileSync(file, "");
    assert.equal(
        writeShardedCasJson(file, contentHash("a"), () => ({}), LIMITS),
        false,
    );
    assert.equal(readShardedCasJson(file, contentHash("a")), null);
});

test("only the user can read the entries", { skip: process.platform === "win32" }, (t) => {
    const dir = join(tempDir(t), "cas");
    fill(dir, 1);
    for (const path of [
        dir,
        join(
            dir,
            readdirSync(dir).find((name) => name.length === 2),
        ),
    ])
        assert.equal(statSync(path).mode & 0o777, 0o700);
});
