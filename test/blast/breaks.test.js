/** What the changes of a git diff broke, and how `plexer blast --diff` and `plexer diff` show it. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describeBreak, findBreaks, findDiffBreaks } from "../../src/blast/breaks.js";
import { changedFiles } from "../../src/blast/diff.js";
import { Project } from "../../src/blast/project.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { breaksAfter } from "../helpers/breaks.js";
import { writeFiles } from "../helpers/fixture.js";

const PLEXER = fileURLToPath(new URL("../../bin/plexer.js", import.meta.url)),
    roots = [];

after(() => {
    closeSqliteStores();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const PROJECT = {
    "price.ts":
        'export function cost(base: number, isNew: boolean) {\n    return base;\n}\nexport function total(items: number[]) {\n    return items.map((item) => cost(item, false));\n}\nexport const label = "Price";\n',
    "buyer.ts": 'import { cost } from "./price";\n\nexport const pay = (isNew: boolean) => cost(1, isNew);\n',
    "sign.ts": 'import { label } from "./price";\n\nexport const sign = label;\n',
    "package.json": '{ "name": "shop" }\n',
    "notes.md": "# Notes\n",
};

/** A project with a commit, then `edit(root)`. */
async function projectAfter(edit) {
    const root = mkdtempSync(join(tmpdir(), "plexer-breaks-")),
        git = (...args) => execFileSync("git", args, { cwd: root });
    roots.push(root);
    for (const [name, text] of Object.entries(PROJECT)) writeFileSync(join(root, name), text);
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=a", "-c", "user.email=a@b.c", "commit", "-qm", "Start");
    edit(root, (name, from, to) => writeFileSync(join(root, name), PROJECT[name].replace(from, to)));
    git("add", "-N", ".");
    await buildGraph(root);
    await warmGrammars(["a.ts"]);
    return root;
}

const breaksIn = (root) => findDiffBreaks(root, changedFiles(root).files).breaks.map(describeBreak);

test("a diff breaks the callers that did not change with it", async () => {
    const root = await projectAfter((_, replace) =>
        replace("price.ts", "isNew: boolean)", "isNew: boolean, rate: number)"),
    );
    assert.deepEqual(breaksIn(root), ["cost needs `rate` -> buyer.ts:L3, price.ts:L5"]);
});

test("a caller that changed with the type of a parameter is not broken", async () => {
    const root = await projectAfter((_, replace) => {
        replace("price.ts", /isNew: boolean|false/g, (found) => (found === "false" ? '"new"' : "isNew: string"));
        replace("buyer.ts", "isNew: boolean", "isNew: string");
    });
    assert.deepEqual(breaksIn(root), []);
});

test("each of two edits in a diff is blamed only for what it broke", async () => {
    const root = await projectAfter((_, replace) => {
        replace("price.ts", /\bcost\b/g, "costs");
        replace("sign.ts", "sign = label", "signed = label");
    });
    assert.deepEqual(breaksIn(root), ["cost is gone -> buyer.ts:L1, buyer.ts:L3"]);
});

test("a deleted file breaks everything that uses it", async () => {
    const root = await projectAfter((folder) => rmSync(join(folder, "price.ts")));
    assert.deepEqual(breaksIn(root).sort(), [
        "cost is gone -> buyer.ts:L1, buyer.ts:L3",
        "label is gone -> sign.ts:L1, sign.ts:L3",
    ]);
});

test("a moved file breaks what still looks for it at its old place", async () => {
    const root = await projectAfter((folder) => renameSync(join(folder, "price.ts"), join(folder, "prices.ts")));
    assert.deepEqual(breaksIn(root).sort(), [
        "cost is gone -> buyer.ts:L1, buyer.ts:L3",
        "label is gone -> sign.ts:L1, sign.ts:L3",
    ]);
});

test("a module that becomes a folder is still at its place", async () => {
    const root = await projectAfter((folder) => {
        mkdirSync(join(folder, "price"));
        renameSync(join(folder, "price.ts"), join(folder, "price", "index.ts"));
    });
    assert.deepEqual(breaksIn(root), []);
});

test("a file with another ending or a file for its folder is still at its place", async () => {
    for (const name of ["price.tsx", "price/index.ts"]) {
        const root = await projectAfter((folder) => {
            mkdirSync(join(folder, "price"));
            renameSync(join(folder, "price.ts"), join(folder, name));
        });
        assert.deepEqual(breaksIn(root), [], name);
    }
});

test("changed settings and texts break no code", async () => {
    const root = await projectAfter((_, replace) => {
        replace("package.json", "shop", "store");
        replace("notes.md", "Notes", "Plans");
    });
    assert.deepEqual(breaksIn(root), []);
});

test("blast --diff lists callers in the same file, but no file that only imports something else", async () => {
    const root = await projectAfter((_, replace) =>
        replace("price.ts", "isNew: boolean)", "isNew: boolean, rate: number)"),
    );
    const run = (...args) =>
        execFileSync(process.execPath, [PLEXER, ...args], {
            cwd: root,
            encoding: "utf8",
            env: { ...process.env, PLEXER_NO_DAEMON: "1" },
        });
    const blast = run("blast", "--diff"),
        diff = run("diff");
    for (const text of [blast, diff]) {
        assert.match(text, /⚠ contract break: cost needs `rate` -> buyer\.ts:L3/);
        assert.match(text, /price\.ts:5 · total|total \(price\.ts:/);
        assert.match(text, /buyer\.ts:3 · pay|pay \(buyer\.ts:/);
        assert.doesNotMatch(text, /sign/);
    }
});

/** What an edit of `price.js` breaks, with these other files. */
async function breaksOf(files, before, after, name = "price.js") {
    const root = mkdtempSync(join(tmpdir(), "plexer-breaks-"));
    roots.push(root);
    writeFiles(root, files);
    return breaksAfter(root, name, before, after);
}

test("a function that is gone breaks calls, references and imports", async () => {
    const files = {
            "buyer.js":
                'import { cost, keep } from "./price.js";\nexport const pay = (sum) => keep(sum) + cost(sum);\n',
            "alias.js": 'import { cost } from "./price.js";\nexport const price = cost;\n',
            "import.js": 'import { cost } from "./price.js";\nexport const ok = 1;\n',
        },
        keep = "export function keep(a) {\n    return a;\n}\n";
    assert.deepEqual(await breaksOf(files, `export function cost(a) {\n    return a * 2;\n}\n${keep}`, keep), [
        "cost is gone -> alias.js:L1, alias.js:L2, buyer.js:L1, buyer.js:L2, import.js:L1",
    ]);
});

test("a new parameter breaks the calls without it, also by another name", async () => {
    const buyer = 'import { cost, scale as size } from "./price.js";\ncost(1, 2);\ncost(1);\nsize(5);\n';
    const before = "export function cost(a) {\n    return a * 2;\n}\nexport const scale = (a) => a * 10;\n",
        after = "export function cost(a, b) {\n    return a * b;\n}\nexport const scale = (a, by) => a * by;\n";
    assert.deepEqual(await breaksOf({ "buyer.js": buyer }, before, after), [
        "cost needs `b` -> buyer.js:L3",
        "scale needs `by` -> buyer.js:L4",
    ]);
});

test("a parameter that a call can leave out breaks nothing", async () => {
    const files = { "buyer.ts": 'import { cost } from "./price.ts";\ncost(42);\n' },
        before = "export function cost(a: number): number {\n    return a;\n}\n";
    for (const [from, to] of [
        ["a: number)", "a: number, b = 2)"],
        ["a: number)", "a: number, b?: number)"],
        ["a: number)", "a: number, ...rest: number[])"],
        ["export", "// What it costs\nexport"],
    ]) {
        assert.deepEqual(await breaksOf(files, before, before.replace(from, to), "price.ts"), [], to);
    }
});

test("calls that can pass a new argument are not broken", async () => {
    const buyer =
        'import { cost } from "./price.js";\nexport function pay(args, items) {\n    return [cost(...args), items.map(cost), cost.apply(null, args), cost(\n        1,\n        2\n    ), "cost(1)"];\n}\n';
    assert.deepEqual(
        await breaksOf(
            { "buyer.js": buyer },
            "export function cost(a) {\n    return a;\n}\n",
            "export function cost(a, b) {\n    return a + b;\n}\n",
        ),
        [],
    );
});

test("a private helper breaks nothing when its callers changed with it", async () => {
    const files = { "buyer.js": 'import { cost } from "./price.js";\nexport const sum = cost(1);\n' },
        before = "function add(a) {\n    return a + 1;\n}\nexport function cost(a) {\n    return add(a);\n}\n";
    assert.deepEqual(await breaksOf(files, before, "export function cost(a) {\n    return a + 1;\n}\n"), []);
    assert.deepEqual(
        await breaksOf(
            files,
            before,
            "function add(a, b) {\n    return a + b;\n}\nexport function cost(a) {\n    return add(a, 1);\n}\n",
        ),
        [],
    );
});

test("a break says how many files were not checked", async () => {
    const buyers = Array.from({ length: 160 }, (_, i) => [
        `buyer${i}.js`,
        'import { cost } from "./price.js";\ncost(1);\n',
    ]);
    const [found] = await breaksOf(
        Object.fromEntries(buyers),
        "export function cost(a) {}\n",
        "export function price(a) {}\n",
    );
    assert.match(found, /^cost is gone -> .* \(10 more files not checked\)$/);
});

/** Another type for the parameter of a function: what its callers pass, the old and new type, and whether that breaks. */
const RETYPED = {
    "price.go": {
        code: (type) => `package price\n\nfunc Cost(a ${type}) {}\n`,
        user: (arg) => [
            "shop/shop.go",
            `package shop\n\nimport "price"\n\nconst limit = 500\n\nfunc run() {\n\tprice.Cost(${arg})\n}\n`,
        ],
        fits: [
            ["limit", "int", "int64"],
            ["-1", "int", "int64"],
            ["2 * 5", "int", "float64"],
            ["'a'", "byte", "rune"],
            ["limit", "byte", "uint8"],
            ["nil", "[]string", "func()"],
        ],
        breaks: [
            ["5", "int", "string"],
            ['"a"', "string", "bool"],
        ],
    },
    "price.py": {
        code: (type) => `def cost(a: ${type}):\n    return a\n`,
        user: (arg) => ["shop.py", `from price import cost\n\nlimit = 3\ndata = b"a"\ncost(${arg})\n`],
        fits: [
            ["limit", "float", "int"],
            ["data", "str", "bytes"],
            ["3", "int", "float"],
            ["True", "bool", "int"],
            ['b"a"', "str", "bytes"],
        ],
        breaks: [
            ['"a"', "str", "int"],
            ["3", "int", "bytes"],
            ['"a"', "str", "bytes"],
        ],
    },
    "price.ts": {
        code: (type) => `export function cost(a: ${type}) {}\n`,
        user: (arg) => ["shop.ts", `import { cost } from "./price";\n\nconst limit: any = 3;\ncost(${arg});\n`],
        fits: [
            ["limit", "string", "number"],
            ["1 as any", "number", "string"],
            ["[]", "string[]", "[]"],
        ],
        breaks: [
            ["3", "number", "string"],
            ["`a`", "string", "symbol"],
            ["[1]", "number[]", "boolean"],
            ["() => 1", "() => number", "string"],
            ["-1", "number", "string"],
        ],
    },
    "price.luau": {
        code: (type) => `local Price = {}\nfunction Price.cost(a: ${type}) end\nreturn Price\n`,
        user: (arg) => ["shop.luau", `local Price = require("./price")\nlocal limit: any = 3\nPrice.cost(${arg})\n`],
        fits: [
            ["limit", "string", "number"],
            ["limit :: any", "string", "number"],
        ],
        breaks: [
            ["3", "number", "string"],
            ['"a"', "string", "boolean"],
        ],
    },
    "src/price.rs": {
        code: (type) => `pub fn cost(a: ${type}) {}\n`,
        user: (arg) => [
            "src/shop.rs",
            `use crate::price::cost;\npub fn run(id: u8) {\n    let limit = 5;\n    cost(${arg});\n}\n`,
        ],
        fits: [
            ["limit", "u32", "u64"],
            ["id.into()", "u32", "u64"],
            ["-1", "i32", "i64"],
            ['"4".parse().unwrap()', "u32", "i64"],
            ["b'a'", "u8", "u16"],
        ],
        breaks: [
            ["5", "u32", "&str"],
            ['"a"', "&str", "bool"],
        ],
    },
};

test("another type breaks a call only when the argument is surely none of it", async () => {
    const settings = {
        "go.mod": "module price\n",
        "Cargo.toml": '[package]\nname = "price"\n',
        "src/lib.rs": "pub mod price;\npub mod shop;\n",
    };
    for (const [name, { code, user, fits, breaks }] of Object.entries(RETYPED)) {
        for (const one of [...fits, ...breaks]) {
            const [arg, from, to] = one,
                [file, text] = user(arg),
                found = await breaksOf({ ...settings, [file]: text }, code(from), code(to), name);
            assert.equal(
                found.length,
                Number(breaks.includes(one)),
                `${name}: ${arg} from ${from} to ${to} gives ${found}`,
            );
        }
    }
});

test("a new parameter that JavaScript code does not use yet breaks nothing", async () => {
    const files = { "buyer.js": 'import { cost } from "./price.js";\ncost(1);\n' },
        before = "export function cost(a) {\n    return a;\n}\n";
    const unused = "export function cost(a, options) {\n    return a;\n}\n",
        used = "export function cost(a, options) {\n    return a * options.rate;\n}\n";
    assert.deepEqual(await breaksOf(files, before, unused), []);
    assert.deepEqual(await breaksOf(files, unused, used), ["cost needs `options` -> buyer.js:L2"]);
});

/** `[file, before, after, what breaks in the file itself]`. */
const OWN = [
    [
        "price.js",
        "function add(a) {\n    return a;\n}\nadd(1);\n",
        "function add(a, b) {\n    return a + b;\n}\nadd(1);\n",
        ["add needs `b` -> price.js:L4"],
    ],
    [
        "price.js",
        "function add(a) {\n    return a;\n}\nadd(1);\n",
        "function plus(a) {\n    return a;\n}\nadd(1);\n",
        ["add is gone -> price.js:L4"],
    ],
    [
        "price.py",
        "def add(a):\n    return a\n\nadd(1)\n",
        "def add(a, b):\n    return a + b\n\nadd(1)\n",
        ["add needs `b` -> price.py:L4"],
    ],
    [
        "price.py",
        "def add(a):\n    return a\n\nadd(1)\n",
        "def plus(a):\n    return a\n\nadd(1)\n",
        ["add is gone -> price.py:L4"],
    ],
    [
        "price.go",
        "package price\n\nfunc add(a int) int { return a }\nvar sum = add(1)\n",
        "package price\n\nfunc add(a int, b int) int { return a + b }\nvar sum = add(1)\n",
        ["add needs `b` -> price.go:L4"],
    ],
    [
        "price.luau",
        "local function add(a: number)\n\treturn a\nend\nadd(1)\nreturn {}\n",
        "local function add(a: number, b: number)\n\treturn a + b\nend\nadd(1)\nreturn {}\n",
        ["add needs `b` -> price.luau:L4"],
    ],
    // The runtime can have what the file no longer defines, and a name inside a function can be another one.
    ["price.js", "function structuredClone(a) {\n    return a;\n}\nstructuredClone(1);\n", "structuredClone(1);\n", []],
    [
        "price.js",
        "function add(a) {\n    return a;\n}\nfunction run(list) {\n    return add(list);\n}\n",
        "function plus(a) {\n    return a;\n}\nfunction run(add) {\n    return add(1);\n}\n",
        [],
    ],
];

test("callers in the edited file itself are checked", async () => {
    for (const [name, before, after, expected] of OWN)
        assert.deepEqual(await breaksOf({ "go.mod": "module price\n" }, before, after, name), expected, after);
});

test("a text that took too long to parse is read again the next time", async () => {
    const root = await projectAfter(() => {}),
        text = "export const add = (a, b) => a + b;\n".repeat(8_000),
        read = () => Project.open(root).extract("price.ts", text);
    process.env.PLEXER_PARSE_TIMEOUT_MS = "1";
    try {
        assert.match(read().warning, /timed out/);
    } finally {
        delete process.env.PLEXER_PARSE_TIMEOUT_MS;
    }
    assert.equal(read().warning, undefined);
});

test("settings and docs that changed in the same prompt do not hide a break", async () => {
    const root = await projectAfter(() => {}),
        before = PROJECT["price.ts"],
        now = before.replace(/\bcost\b/g, "costs");
    const found = findBreaks(root, "price.ts", before, now, {
        edited: ["price.ts", "package.json", "notes.md", "gone.ts"],
    });
    assert.deepEqual(found.map(describeBreak), ["cost is gone -> buyer.ts:L1, buyer.ts:L3"]);
});
