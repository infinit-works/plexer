/**
 * An index that is updated after an edit equals one that is built from nothing: the same definitions, links, lines and confidence.
 * For more edits than `npm test` makes: `ROUNDS=500 SEED=7 node --test test/graph/updates.test.js`
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores, readGraphFromSqlite } from "../../src/storage/sqlite-store.js";
import { readFixture } from "../helpers/fixture.js";
import { damaged, randomNumbers, readProjects } from "../helpers/uses.js";

const ROUNDS = Number(process.env.ROUNDS ?? 6), SEED = Number(process.env.SEED ?? 1);
const DECLARED = /\b(?:func|def|function|class|struct|enum|trait|type|interface|fn|fun|const|module|defmodule|let|var|static|int|void) +(\w+)/g;
const parent = mkdtempSync(join(tmpdir(), "plexer-updates-"));

after(() => {
    closeSqliteStores();
    rmSync(parent, { recursive: true, force: true });
});

const pick = (list, random) => list[random(list.length)];

/** One change of the files, as `{ path: text }`. A text of null deletes the file. */
const EDITS = {
    rename(files, path, random) {
        const names = [...files.get(path).matchAll(DECLARED)].map(([, name]) => name);
        return names.length ? { [path]: files.get(path).replace(new RegExp(`\\b${pick(names, random)}\\b`), (name) => `${name}Two`) } : {};
    },
    renameEverywhere(files, path, random) {
        const names = [...files.get(path).matchAll(DECLARED)].map(([, name]) => name), name = names.length ? pick(names, random) : "";
        return Object.fromEntries([...files].filter(([, text]) => name && text.includes(name)).map(([one, text]) => [one, text.replaceAll(new RegExp(`\\b${name}\\b`, "g"), `${name}Two`)]));
    },
    damage: (files, path, random) => ({ [path]: damaged(files.get(path), random) }),
    swapWords(files, path, random) {
        const words = [...files.get(path).matchAll(/\b[A-Za-z_]\w{2,}/g)];
        if (!words.length) return {};
        const { index, 0: word } = pick(words, random), text = files.get(path);
        return { [path]: text.slice(0, index) + pick(words, random)[0] + text.slice(index + word.length) };
    },
    dropLines(files, path, random) {
        const lines = files.get(path).split("\n");
        lines.splice(random(lines.length), 1 + random(12));
        return { [path]: lines.join("\n") };
    },
    addLine: (files, path, random) => ({ [path]: `${files.get(path)}\n${pick(files.get(path).split("\n"), random)}\n` }),
    empty: (files, path) => ({ [path]: "\n" }),
    remove: (files, path) => (files.size > 1 ? { [path]: null } : {}),
    move: (files, path) => ({ [path]: null, [path.replace(/(\.\w+)$/, "_two$1")]: files.get(path) }),
};

function write(root, change) {
    for (const [path, text] of Object.entries(change)) {
        if (text === null) { rmSync(join(root, path), { force: true }); continue; }
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
    }
}

async function index(root) {
    await buildGraph(root, { graphOnly: true });
    const { nodes, edges } = readGraphFromSqlite(join(root, "plexer")).graph;
    return [...nodes, ...edges].map((row) => JSON.stringify(row)).sort();
}

const linkedFiles = { name: "links to docs and settings", files: new Map(Object.entries(readFixture("linked-files"))) };

for (const [i, { name, files: original }] of [...readProjects(), linkedFiles].entries()) {
    test(`${name}: an updated index equals a new one`, async () => {
        const random = randomNumbers(SEED * 1000 + i), root = mkdtempSync(join(parent, "updated-"));
        let files = new Map(original);
        write(root, Object.fromEntries(files));
        await index(root);
        for (let round = 0; round < ROUNDS; round++) {
            const kind = pick(Object.keys(EDITS), random), path = pick([...files.keys()], random);
            // Going back to the first text brings back what the last edits removed.
            const undo = round % 4 === 3, change = undo ? Object.fromEntries([...files.keys(), ...original.keys()].map((one) => [one, original.get(one) ?? null])) : EDITS[kind](files, path, random);
            write(root, change);
            files = new Map([...new Map([...files, ...Object.entries(change)])].filter(([, text]) => text !== null));
            const fresh = mkdtempSync(join(parent, "new-"));
            write(fresh, Object.fromEntries(files));
            const updated = await index(root), built = await index(fresh);
            closeSqliteStores();
            rmSync(fresh, { recursive: true, force: true });
            const has = new Set(updated), wants = new Set(built);
            assert.deepEqual({ missing: built.filter((row) => !has.has(row)), extra: updated.filter((row) => !wants.has(row)) }, { missing: [], extra: [] }, `round ${round}: ${undo ? "undo all" : `${kind} ${path}`}`);
        }
        rmSync(root, { recursive: true, force: true });
    });
}
