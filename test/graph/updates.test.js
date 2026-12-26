/**
 * An index that is updated after an edit equals one that is built from nothing: the same definitions, links, lines, confidence, words to
 * search for, and pieces of code to compare.
 * For more edits than `npm test` makes: `ROUNDS=500 SEED=7 node --test test/graph/updates.test.js`
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { extractAndResolveArtifactLinks } from "../../src/graph/artifact-links.js";
import { buildGraph } from "../../src/graph/build.js";
import { ensureFreshGraph } from "../../src/graph/refresh.js";
import { readPairs, readSearchDocs } from "../../src/ask/search-index.js";
import { closeSqliteStores, getSqliteMeta, openSqliteStore, queryAstShingles, readGraphFromSqlite } from "../../src/storage/sqlite-store.js";
import { readResolveOptions } from "../../src/graph/extract-cache.js";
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
    /** Uses another definition of the project, such as another type for a result. */
    swapNames(files, path, random) {
        const names = [...files.values()].flatMap((text) => [...text.matchAll(DECLARED)].map(([, name]) => name)), text = files.get(path);
        const uses = names.length ? [...text.matchAll(new RegExp(`\\b(?:${[...new Set(names)].join("|")})\\b`, "g"))] : [];
        if (!uses.length) return {};
        const { index, 0: name } = pick(uses, random);
        return { [path]: text.slice(0, index) + pick(names, random) + text.slice(index + name.length) };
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
        if (text === null) {
            rmSync(join(root, path), { force: true });
            for (let dir = dirname(join(root, path)); dir !== root && existsSync(dir) && !readdirSync(dir).length; dir = dirname(dir)) rmdirSync(dir);
            continue;
        }
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
    }
}

/** Settings of an index that depend on the project alone. */
const SETTINGS = ["docs_hash", "artifacts_hash", "config_hash", "luau_key"];

/** All that an index says about a project, as one text for each fact. */
async function index(root, update = buildGraph) {
    await update(root, { graphOnly: true });
    const outDir = join(root, "plexer"), { nodes, edges, meta } = readGraphFromSqlite(outDir).graph, store = openSqliteStore(outDir, { create: false });
    const { nodeIds, lengths } = readSearchDocs(store), texts = store.db.prepare("SELECT path, content_hash FROM files").all();
    const words = store.db.prepare("SELECT term FROM search_terms").all().flatMap(({ term }) => {
        const pairs = readPairs(store, term, nodeIds);
        return pairs.flatMap((id, i) => (i % 2 ? [] : { term, id: nodeIds.get(id), weight: pairs[i + 1] }));
    });
    const outside = Object.entries(JSON.parse(getSqliteMeta(store, "outside_names"))).map(([path, names]) => ({ path, names: names.sort() }));
    const counts = { nodes: meta.nodeCount, edges: meta.edgeCount, scopes: meta.scopes, languages: meta.languages, options: readResolveOptions(store, root) };
    const facts = [...nodes, ...edges, ...queryAstShingles(store), ...[...nodeIds].map(([id, name]) => ({ name, length: lengths.get(id) })), ...texts, ...words, ...outside, counts];
    return [...facts, ...SETTINGS.map((key) => ({ [key]: getSqliteMeta(store, key) }))].map((fact) => JSON.stringify(fact).replaceAll(root, "")).sort();
}

const linkedFiles = { name: "links to docs and settings", files: new Map(Object.entries(readFixture("linked-files"))) };
/** Luau has its own linker, also for `.lua` files in a Luau project. The TypeScript has some of the same names. */
const luau = {
    name: "luau",
    files: new Map(Object.entries({
        ".luaurc": "{ \"languageMode\": \"strict\" }\n",
        "src/store.luau": "export type Item = { name: string, price: number }\nlocal Store = {}\nfunction Store.price(item: Item): number\n    return item.price\nend\nfunction Store.total(items: { Item }): number\n    local sum = 0\n    for _, item in items do\n        sum += Store.price(item)\n    end\n    return sum\nend\nreturn Store\n",
        "src/cart.luau": "local Store = require(\"./store\")\nlocal Cart = {}\nfunction Cart.pay(items: { Store.Item })\n    return Store.total(items)\nend\nreturn Cart\n",
        "src/shop.luau": "local Cart = require(\"./cart\")\nlocal Store = require(\"./store\")\nlocal function open(items: { Store.Item })\n    return Cart.pay(items) + Store.price(items[1])\nend\nreturn open\n",
        "src/old.lua": "local Store = require(\"./store\")\nreturn function(item) return Store.price(item) end\n",
        "web/price.ts": "export function price(value: number) { return value; }\nexport class Cart { pay() { return price(1); } }\n",
        "web/main.ts": "import { Cart, price } from \"./price\";\nexport const total = price(2) + new Cart().pay();\n",
        ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`web/other${i}.ts`, `export const other${i} = ${i};\n`])),
    })),
};

for (const [i, { name, files: original }] of [...readProjects(), linkedFiles, luau].entries()) {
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
            const updated = await index(root, ensureFreshGraph), built = await index(fresh);
            closeSqliteStores();
            rmSync(fresh, { recursive: true, force: true });
            const has = new Set(updated), wants = new Set(built);
            assert.deepEqual({ missing: built.filter((row) => !has.has(row)), extra: updated.filter((row) => !wants.has(row)) }, { missing: [], extra: [] }, `round ${round}: ${undo ? "undo all" : `${kind} ${path}`}`);
        }
        rmSync(root, { recursive: true, force: true });
    });
}

test("an edit matters to who uses the edited definition through another one in its file", async () => {
    const root = mkdtempSync(join(parent, "chain-")), store = (type) => `import { Cart, Order } from "./types";\nfunction inner() { return new ${type}(); }\nexport function make() { return inner(); }\n`;
    const types = "export class Cart { total() { return 1; } }\nexport class Order { total() { return 2; } }\n", user = "import { make } from \"./store\";\nexport const sum = make().total();\n";
    const others = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`src/other${i}.ts`, `export const other${i} = ${i};\n`]));
    const linked = async () => (await index(root, ensureFreshGraph)).filter((row) => row.includes('"relation":"calls"') && row.includes("user.ts") && row.includes("total"));
    write(root, { "src/types.ts": types, "src/store.ts": store("Cart"), "src/user.ts": user, ...others });
    await index(root);
    write(root, { "src/store.ts": store("Order") });
    const rows = await linked();
    assert.equal(rows.length, 1);
    assert.match(rows[0], /types\.ts#Order\.total/);
});

test("Luau files keep their links after a small edit", async () => {
    const root = mkdtempSync(join(parent, "luau-")), calls = (rows) => rows.filter((row) => row.includes('"relation":"calls"') && row.includes(".luau"));
    write(root, Object.fromEntries(luau.files));
    const before = calls(await index(root));
    assert.ok(before.length >= 4);
    write(root, { "src/cart.luau": luau.files.get("src/cart.luau").replace("return Store.total(items)", "return Store.total(items) * 2") });
    assert.deepEqual(calls(await index(root, ensureFreshGraph)), before);
    write(root, { "web/price.ts": luau.files.get("web/price.ts").replaceAll("price", "total") });
    assert.deepEqual(calls(await index(root, ensureFreshGraph)).filter((row) => row.includes(".luau#")), before.filter((row) => row.includes(".luau#")));
});

test("comments in a schema link to nothing, with and without an index", async () => {
    const root = mkdtempSync(join(parent, "schema-"));
    write(root, { "docs/guide.md": "# Guide\n", "users.proto": "syntax = \"proto3\";\n// @see docs/guide.md\nmessage User { string name = 1; }\n", "a.js": "// @see docs/guide.md\nexport const a = 1;\n" });
    const rows = await index(root), nodes = ["users.proto", "a.js"].map((path) => ({ id: path, path, kind: "file" }));
    const wanted = ["a.js -> docs/guide.md"], linksOf = (edges) => edges.filter(({ relation }) => relation === "doc_link").map(({ source, target }) => `${source} -> ${target}`);
    assert.deepEqual(linksOf(rows.map((row) => JSON.parse(row))), wanted);
    assert.deepEqual(linksOf(extractAndResolveArtifactLinks(root, nodes).edges), wanted);
});
