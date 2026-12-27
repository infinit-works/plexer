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
import {
    closeSqliteStores,
    getSqliteMeta,
    openSqliteStore,
    queryAstShingles,
    readGraphFromSqlite,
} from "../../src/storage/sqlite-store.js";
import { readResolveOptions, writeResolveOptions } from "../../src/graph/extract-cache.js";
import { readFixture } from "../helpers/fixture.js";
import { damaged, randomNumbers, readProjects } from "../helpers/uses.js";

const ROUNDS = Number(process.env.ROUNDS ?? 6),
    SEED = Number(process.env.SEED ?? 1);
const DECLARED =
    /\b(?:func|def|function|class|struct|enum|trait|type|interface|fn|fun|const|module|defmodule|let|var|static|int|void) +(\w+)/g;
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
        return names.length
            ? { [path]: files.get(path).replace(new RegExp(`\\b${pick(names, random)}\\b`), (name) => `${name}Two`) }
            : {};
    },
    renameEverywhere(files, path, random) {
        const names = [...files.get(path).matchAll(DECLARED)].map(([, name]) => name),
            name = names.length ? pick(names, random) : "";
        return Object.fromEntries(
            [...files]
                .filter(([, text]) => name && text.includes(name))
                .map(([one, text]) => [one, text.replaceAll(new RegExp(`\\b${name}\\b`, "g"), `${name}Two`)]),
        );
    },
    damage: (files, path, random) => ({ [path]: damaged(files.get(path), random) }),
    swapWords(files, path, random) {
        const words = [...files.get(path).matchAll(/\b[A-Za-z_]\w{2,}/g)];
        if (!words.length) return {};
        const { index, 0: word } = pick(words, random),
            text = files.get(path);
        return { [path]: text.slice(0, index) + pick(words, random)[0] + text.slice(index + word.length) };
    },
    /** Uses another definition of the project, such as another type for a result. */
    swapNames(files, path, random) {
        const names = [...files.values()].flatMap((text) => [...text.matchAll(DECLARED)].map(([, name]) => name)),
            text = files.get(path);
        const uses = names.length
            ? [...text.matchAll(new RegExp(`\\b(?:${[...new Set(names)].join("|")})\\b`, "g"))]
            : [];
        if (!uses.length) return {};
        const { index, 0: name } = pick(uses, random);
        return { [path]: text.slice(0, index) + pick(names, random) + text.slice(index + name.length) };
    },
    dropLines(files, path, random) {
        const lines = files.get(path).split("\n");
        lines.splice(random(lines.length), 1 + random(12));
        return { [path]: lines.join("\n") };
    },
    /** Mostly one more statement inside a function, which others do not see. */
    repeatLine(files, path, random) {
        const lines = files.get(path).split("\n"),
            i = random(lines.length);
        return { [path]: lines.toSpliced(i, 0, lines[i]).join("\n") };
    },
    addLine: (files, path, random) => ({
        [path]: `${files.get(path)}\n${pick(files.get(path).split("\n"), random)}\n`,
    }),
    empty: (files, path) => ({ [path]: "\n" }),
    remove: (files, path) => (files.size > 1 ? { [path]: null } : {}),
    move: (files, path) => ({ [path]: null, [path.replace(/(\.\w+)$/, "_two$1")]: files.get(path) }),
};

function write(root, change) {
    for (const [path, text] of Object.entries(change)) {
        if (text === null) {
            rmSync(join(root, path), { force: true });
            for (
                let dir = dirname(join(root, path));
                dir !== root && existsSync(dir) && !readdirSync(dir).length;
                dir = dirname(dir)
            )
                rmdirSync(dir);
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
    const outDir = join(root, "plexer"),
        { nodes, edges, meta } = readGraphFromSqlite(outDir).graph,
        store = openSqliteStore(outDir, { create: false });
    const { nodeIds, lengths } = readSearchDocs(store),
        texts = store.db.prepare("SELECT path, content_hash FROM files").all();
    const words = store.db
        .prepare("SELECT term FROM search_terms")
        .all()
        .flatMap(({ term }) => {
            const pairs = readPairs(store, term, nodeIds);
            return pairs.flatMap((id, i) => (i % 2 ? [] : { term, id: nodeIds.get(id), weight: pairs[i + 1] }));
        });
    const outside = Object.entries(JSON.parse(getSqliteMeta(store, "outside_names"))).map(([path, names]) => ({
        path,
        names: names.sort(),
    }));
    const counts = {
        nodes: meta.nodeCount,
        edges: meta.edgeCount,
        scopes: meta.scopes,
        languages: meta.languages,
        options: readResolveOptions(store, root),
    };
    const facts = [
        ...nodes,
        ...edges,
        ...queryAstShingles(store),
        ...[...nodeIds].map(([id, name]) => ({ name, length: lengths.get(id) })),
        ...texts,
        ...words,
        ...outside,
        counts,
    ];
    return [...facts, ...SETTINGS.map((key) => ({ [key]: getSqliteMeta(store, key) }))]
        .map((fact) => JSON.stringify(fact).replaceAll(root, ""))
        .sort();
}

/** Updates an index, and says whether it linked only the edited files. All others store the options again, without the mark. */
async function updated(root) {
    const store = () => openSqliteStore(join(root, "plexer"), { create: false });
    writeResolveOptions(store(), { ...readResolveOptions(store(), root), isMarked: true });
    await ensureFreshGraph(root, { graphOnly: true });
    const { isMarked, ...options } = readResolveOptions(store(), root);
    if (isMarked) writeResolveOptions(store(), options);
    return { facts: await index(root, () => {}), isPart: Boolean(isMarked) };
}

let parts = 0;

const linkedFiles = { name: "links to docs and settings", files: new Map(Object.entries(readFixture("linked-files"))) };
/** Luau has its own linker, also for `.lua` files in a Luau project. The TypeScript has some of the same names. */
const luau = {
    name: "luau",
    files: new Map(
        Object.entries({
            ".luaurc": '{ "languageMode": "strict" }\n',
            "src/store.luau":
                "export type Item = { name: string, price: number }\nlocal Store = {}\nfunction Store.price(item: Item): number\n    return item.price\nend\nfunction Store.total(items: { Item }): number\n    local sum = 0\n    for _, item in items do\n        sum += Store.price(item)\n    end\n    return sum\nend\nreturn Store\n",
            "src/cart.luau":
                'local Store = require("./store")\nlocal Cart = {}\nfunction Cart.pay(items: { Store.Item })\n    return Store.total(items)\nend\nreturn Cart\n',
            "src/shop.luau":
                'local Cart = require("./cart")\nlocal Store = require("./store")\nlocal function open(items: { Store.Item })\n    return Cart.pay(items) + Store.price(items[1])\nend\nreturn open\n',
            "src/old.lua": 'local Store = require("./store")\nreturn function(item) return Store.price(item) end\n',
            "web/price.ts":
                "export function price(value: number) { return value; }\nexport class Cart { pay() { return price(1); } }\n",
            "web/main.ts":
                'import { Cart, price } from "./price";\nexport const total = price(2) + new Cart().pay();\n',
            ...Object.fromEntries(
                Array.from({ length: 8 }, (_, i) => [`web/other${i}.ts`, `export const other${i} = ${i};\n`]),
            ),
        }),
    ),
};

for (const [i, { name, files: original }] of [...readProjects(), linkedFiles, luau].entries()) {
    test(`${name}: an updated index equals a new one`, async () => {
        const random = randomNumbers(SEED * 1000 + i),
            root = mkdtempSync(join(parent, "updated-"));
        let files = new Map(original);
        write(root, Object.fromEntries(files));
        await index(root);
        for (let round = 0; round < ROUNDS; round++) {
            const kind = random(3) ? pick(Object.keys(EDITS), random) : "repeatLine",
                path = pick([...files.keys()], random);
            // Going back to the first text brings back what the last edits removed.
            const undo = round % 4 === 3,
                change = undo
                    ? Object.fromEntries(
                          [...files.keys(), ...original.keys()].map((one) => [one, original.get(one) ?? null]),
                      )
                    : EDITS[kind](files, path, random);
            write(root, change);
            files = new Map([...new Map([...files, ...Object.entries(change)])].filter(([, text]) => text !== null));
            const fresh = mkdtempSync(join(parent, "new-"));
            write(fresh, Object.fromEntries(files));
            const { facts, isPart } = await updated(root),
                built = await index(fresh);
            if (isPart) parts++;
            closeSqliteStores();
            rmSync(fresh, { recursive: true, force: true });
            const has = new Set(facts),
                wants = new Set(built);
            assert.deepEqual(
                { missing: built.filter((row) => !has.has(row)), extra: facts.filter((row) => !wants.has(row)) },
                { missing: [], extra: [] },
                `round ${round}: ${undo ? "undo all" : `${kind} ${path}`}`,
            );
        }
        rmSync(root, { recursive: true, force: true });
    });
}

test("many of these edits linked only the edited files", () => assert.ok(parts > ROUNDS * 10, `only ${parts} did`));

const PY_TYPES = {
    "goods.py":
        "class Cart:\n    def total(self):\n        return 1\nclass Order:\n    def total(self):\n        return 2\n",
};
const TS_TYPES = {
    "goods.ts": "export class Cart { total() { return 1; } }\nexport class Order { total() { return 2; } }\n",
};
const OTHERS = Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [`others/n${i}.ts`, `export const n${i} = ${i};\n`]),
);
const JS_TYPES = "class Cart { total() { return 1; } }\nclass Order { total() { return 2; } }\n";
/** Edits of files, as `[files, edit, another edit]`, that change what other files mean, or that others say something about. */
const FAR = {
    "through another definition of the same file": [
        {
            ...TS_TYPES,
            "store.ts":
                'import { Cart, Order } from "./goods";\nfunction inner() { return new Cart(); }\nexport function make() { return inner(); }\n',
            "user.ts": 'import { make } from "./store";\nexport const sum = make().total();\n',
        },
        {
            "store.ts":
                'import { Cart, Order } from "./goods";\nfunction inner() { return new Order(); }\nexport function make() { return inner(); }\n',
        },
    ],
    "through a member that nobody names": [
        {
            ...PY_TYPES,
            "store.py":
                "from goods import Cart, Order\ndef inner():\n    return Cart()\nclass Shelf:\n    def __getitem__(self, i):\n        return inner()\n",
            "user.py": "from store import Shelf\ndef use(s: Shelf):\n    return s[0].total()\n",
        },
        {
            "store.py":
                "from goods import Cart, Order\ndef inner():\n    return Order()\nclass Shelf:\n    def __getitem__(self, i):\n        return inner()\n",
        },
    ],
    "what a file exports as a whole": [
        {
            "a.js": `${JS_TYPES}module.exports = new Cart();\n`,
            "b.js": 'export { default as cart } from "./a";\n',
            "c.js": 'import { cart } from "./b";\nexport const x = cart.total();\n',
        },
        { "a.js": `${JS_TYPES}module.exports = new Order();\n` },
    ],
    "one of two imports": [
        {
            ...PY_TYPES,
            "fast.py": "from goods import Cart, Order\ndef quick():\n    return Cart()\n",
            "slow.py": "from goods import Cart\ndef plain():\n    return Cart()\n",
            "user.py":
                "try:\n    from fast import quick as run\nexcept ImportError:\n    from slow import plain as run\nrun().total()\n",
        },
        { "fast.py": "from goods import Cart, Order\ndef quick():\n    return Order()\n" },
        { "fast.py": "from goods import Cart, Order\ndef quick2():\n    return Order()\n" },
    ],
    "a comment about a name that another file has too": [
        {
            "a.ts": "/** @see helper */\nexport function helper() { return 1; }\n",
            "b.ts": "export function helper() { return 1; }\n",
        },
        { "a.ts": "/** @see helper */\nexport function other() { return 1; }\n" },
    ],
    "a comment in one edited file about a name in another": [
        { "a.ts": "/** @see helper */\nexport const a = 1;\n", "b.ts": "export function helper() { return 1; }\n" },
        { "a.ts": "/** @see helper */\nexport const a = 2;\n", "b.ts": "export function helper2() { return 1; }\n" },
    ],
    "a class for a table": [
        {
            "db/schema.sql": "CREATE TABLE categories (id INT);\n",
            "a.ts": "export class CategoryRepository { find() { return 1; } }\n",
        },
        { "a.ts": "export class Thing { find() { return 1; } }\n" },
    ],
    "imports on other lines": [
        { "x.css": "a{}\n", "a.ts": 'import "./x.css";\nexport const a = 1;\n' },
        { "a.ts": '\nimport "./x.css";\nexport const a = 1;\n' },
    ],
    "static members in a small file": [
        { "q.js": "export class Q { static make() {} static limit = 5; }\n" },
        { "q.js": "export class Q {  static make() {} static limit = 5; }\n" },
        { "q.js": "export class Q {  static make() {} static limit = 6; }\n" },
    ],
    "a default argument in a header that the file does not include": [
        {
            "core.h":
                "namespace garage {\nstruct Wheel { int w; };\nint helper(int a, int b = 2);\nint helper(const Wheel& w);\n}\n",
            "core.cpp":
                '#include "core.h"\nnamespace garage {\nint twice() { return helper(1); }\nint helper(int a, int b) { return a; }\nint helper(const Wheel& w) { return 1; }\n}\n',
            "use.cpp": "int use_it() {\n    return garage::helper(1);\n}\n",
        },
        { "use.cpp": "int use_it() {\n    int x = 1;\n    return garage::helper(1);\n}\n" },
    ],
};

for (const [name, [first, ...changes]] of Object.entries(FAR)) {
    test(`an update sees ${name}`, async () => {
        const root = mkdtempSync(join(parent, "far-")),
            files = { ...OTHERS, ...first };
        write(root, files);
        await index(root);
        for (const change of changes) {
            const fresh = mkdtempSync(join(parent, "new-"));
            write(root, change);
            write(fresh, Object.assign(files, change));
            assert.deepEqual((await updated(root)).facts, await index(fresh));
            closeSqliteStores();
        }
    });
}

test("a statement inside a function links only that file, in each language", async () => {
    const body = {
        "a.ts": "export function a() {\n    b();\n}\nfunction b() {}\n",
        "a.py": "def a():\n    b()\ndef b():\n    pass\n",
        "a.go": "package a\n\nfunc A() {\n\tb()\n}\nfunc b() {}\n",
        "a.rs": "pub fn a() {\n    b();\n}\nfn b() {}\n",
        "a.cpp": "int b() { return 1; }\nint a() {\n    b();\n    return 1;\n}\n",
        "A.java": "class A {\n    void a() {\n        b();\n    }\n    void b() {}\n}\n",
        "a.rb": "def b\nend\ndef a\n    b()\nend\n",
        "a.kt": "fun a() {\n    b()\n}\nfun b() {}\n",
    };
    for (const [path, text] of Object.entries(body)) {
        const root = mkdtempSync(join(parent, "inside-"));
        write(root, { ...OTHERS, [path]: text });
        await index(root);
        write(root, { [path]: text.replace(/^( +|\t+)(b\(\);?)$/m, "$1$2\n$1$2") });
        assert.equal((await updated(root)).isPart, true, path);
    }
});

test("Luau files keep their links after a small edit", async () => {
    const root = mkdtempSync(join(parent, "luau-")),
        calls = (rows) => rows.filter((row) => row.includes('"relation":"calls"') && row.includes(".luau"));
    write(root, Object.fromEntries(luau.files));
    const before = calls(await index(root));
    assert.ok(before.length >= 4);
    write(root, {
        "src/cart.luau": luau.files
            .get("src/cart.luau")
            .replace("return Store.total(items)", "return Store.total(items) * 2"),
    });
    assert.deepEqual(calls(await index(root, ensureFreshGraph)), before);
    write(root, { "web/price.ts": luau.files.get("web/price.ts").replaceAll("price", "total") });
    assert.deepEqual(
        calls(await index(root, ensureFreshGraph)).filter((row) => row.includes(".luau#")),
        before.filter((row) => row.includes(".luau#")),
    );
});

test("a component without a script has no members", async () => {
    const root = mkdtempSync(join(parent, "component-")),
        files = Object.fromEntries(
            ["svelte", "vue", "astro"].flatMap((ext) => [
                [`A.${ext}`, "<p>hi</p>\n"],
                [`${ext}.ts`, `import A from "./A.${ext}";\nexport const c = A.render();\n`],
            ]),
        );
    write(root, files);
    const imports = (await index(root)).map((row) => JSON.parse(row)).filter(({ relation }) => relation === "imports");
    assert.deepEqual(imports.map(({ target }) => target).sort(), ["A.astro", "A.svelte", "A.vue"]);
});

test("comments in a schema link to nothing, with and without an index", async () => {
    const root = mkdtempSync(join(parent, "schema-"));
    write(root, {
        "docs/guide.md": "# Guide\n",
        "users.proto": 'syntax = "proto3";\n// @see docs/guide.md\nmessage User { string name = 1; }\n',
        "a.js": "// @see docs/guide.md\nexport const a = 1;\n",
    });
    const rows = await index(root),
        nodes = ["users.proto", "a.js"].map((path) => ({ id: path, path, kind: "file" }));
    const wanted = ["a.js -> docs/guide.md"],
        linksOf = (edges) =>
            edges
                .filter(({ relation }) => relation === "doc_link")
                .map(({ source, target }) => `${source} -> ${target}`);
    assert.deepEqual(linksOf(rows.map((row) => JSON.parse(row))), wanted);
    assert.deepEqual(linksOf(extractAndResolveArtifactLinks(root, nodes).edges), wanted);
});
