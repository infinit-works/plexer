/** What the changes of a git diff broke, and how `plexer blast --diff` and `plexer diff` show it. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findDiffBreaks } from "../../src/blast/breaks.js";
import { changedFiles } from "../../src/blast/diff.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammarsFor } from "../../src/graph/extract-any.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { describeBreak } from "../../src/util/confidence.js";
import { breaksAfter } from "../helpers/breaks.js";
import { writeFiles } from "../helpers/fixture.js";

const PLEXER = fileURLToPath(new URL("../../bin/plexer.js", import.meta.url)), roots = [];

after(() => {
    closeSqliteStores();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const PROJECT = {
    "price.ts": "export function cost(base: number, isNew: boolean) {\n    return base;\n}\nexport function total(items: number[]) {\n    return items.map((item) => cost(item, false));\n}\nexport const label = \"Price\";\n",
    "buyer.ts": "import { cost } from \"./price\";\n\nexport const pay = (isNew: boolean) => cost(1, isNew);\n",
    "sign.ts": "import { label } from \"./price\";\n\nexport const sign = label;\n",
    "package.json": "{ \"name\": \"shop\" }\n",
    "notes.md": "# Notes\n",
};

/** A project with a commit, then `edit(root)`. */
async function projectAfter(edit) {
    const root = mkdtempSync(join(tmpdir(), "plexer-breaks-")), git = (...args) => execFileSync("git", args, { cwd: root });
    roots.push(root);
    for (const [name, text] of Object.entries(PROJECT)) writeFileSync(join(root, name), text);
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=a", "-c", "user.email=a@b.c", "commit", "-qm", "Start");
    edit(root, (name, from, to) => writeFileSync(join(root, name), PROJECT[name].replace(from, to)));
    git("add", "-N", ".");
    await buildGraph(root);
    await warmGrammarsFor(["a.ts"]);
    return root;
}

const breaksIn = (root) => findDiffBreaks(root, changedFiles(root).files).breaks.map(describeBreak);

test("a diff breaks the callers that did not change with it", async () => {
    const root = await projectAfter((_, replace) => replace("price.ts", "isNew: boolean)", "isNew: boolean, rate: number)"));
    assert.deepEqual(breaksIn(root), ["cost needs `rate` -> buyer.ts:L3, price.ts:L5"]);
});

test("a caller that changed with the type of a parameter is not broken", async () => {
    const root = await projectAfter((_, replace) => {
        replace("price.ts", /isNew: boolean|false/g, (found) => (found === "false" ? "\"new\"" : "isNew: string"));
        replace("buyer.ts", "isNew: boolean", "isNew: string");
    });
    assert.deepEqual(breaksIn(root), []);
});

test("a deleted file breaks everything that uses it", async () => {
    const root = await projectAfter((folder) => rmSync(join(folder, "price.ts")));
    assert.deepEqual(breaksIn(root).sort(), ["cost is gone -> buyer.ts:L1, buyer.ts:L3", "label is gone -> sign.ts:L1, sign.ts:L3"]);
});

test("a moved file breaks what still looks for it at its old place", async () => {
    const root = await projectAfter((folder) => renameSync(join(folder, "price.ts"), join(folder, "prices.ts")));
    assert.deepEqual(breaksIn(root).sort(), ["cost is gone -> buyer.ts:L1, buyer.ts:L3", "label is gone -> sign.ts:L1, sign.ts:L3"]);
});

test("changed settings and texts break no code", async () => {
    const root = await projectAfter((_, replace) => { replace("package.json", "shop", "store"); replace("notes.md", "Notes", "Plans"); });
    assert.deepEqual(breaksIn(root), []);
});

test("blast --diff lists callers in the same file, but no file that only imports something else", async () => {
    const root = await projectAfter((_, replace) => replace("price.ts", "isNew: boolean)", "isNew: boolean, rate: number)"));
    const run = (...args) => execFileSync(process.execPath, [PLEXER, ...args], { cwd: root, encoding: "utf8", env: { ...process.env, PLEXER_NO_DAEMON: "1" } });
    const blast = run("blast", "--diff"), diff = run("diff");
    for (const text of [blast, diff]) {
        assert.match(text, /⚠ contract break: cost needs `rate` -> buyer\.ts:L3/);
        assert.match(text, /total \(price\.ts:/);
        assert.match(text, /pay \(buyer\.ts:/);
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
        "buyer.js": "import { cost, keep } from \"./price.js\";\nexport const pay = (sum) => keep(sum) + cost(sum);\n",
        "alias.js": "import { cost } from \"./price.js\";\nexport const price = cost;\n",
        "import.js": "import { cost } from \"./price.js\";\nexport const ok = 1;\n",
    }, keep = "export function keep(a) {\n    return a;\n}\n";
    assert.deepEqual(await breaksOf(files, `export function cost(a) {\n    return a * 2;\n}\n${keep}`, keep), ["cost is gone -> alias.js:L1, alias.js:L2, buyer.js:L1, buyer.js:L2, import.js:L1"]);
});

test("a new parameter breaks the calls without it, also by another name", async () => {
    const buyer = "import { cost, scale as size } from \"./price.js\";\ncost(1, 2);\ncost(1);\nsize(5);\n";
    const before = "export function cost(a) {\n    return a * 2;\n}\nexport const scale = (a) => a * 10;\n", after = "export function cost(a, b) {\n    return a * b;\n}\nexport const scale = (a, by) => a * by;\n";
    assert.deepEqual(await breaksOf({ "buyer.js": buyer }, before, after), ["cost needs `b` -> buyer.js:L3", "scale needs `by` -> buyer.js:L4"]);
});

test("a parameter that a call can leave out breaks nothing", async () => {
    const files = { "buyer.ts": "import { cost } from \"./price.ts\";\ncost(42);\n" }, before = "export function cost(a: number): number {\n    return a;\n}\n";
    for (const [from, to] of [["a: number)", "a: number, b = 2)"], ["a: number)", "a: number, b?: number)"], ["a: number)", "a: number, ...rest: number[])"], ["export", "// What it costs\nexport"]]) {
        assert.deepEqual(await breaksOf(files, before, before.replace(from, to), "price.ts"), [], to);
    }
});

test("calls that can pass a new argument are not broken", async () => {
    const buyer = "import { cost } from \"./price.js\";\nexport function pay(args, items) {\n    return [cost(...args), items.map(cost), cost.apply(null, args), cost(\n        1,\n        2\n    ), \"cost(1)\"];\n}\n";
    assert.deepEqual(await breaksOf({ "buyer.js": buyer }, "export function cost(a) {\n    return a;\n}\n", "export function cost(a, b) {\n    return a + b;\n}\n"), []);
});

test("a private helper breaks nothing when its callers changed with it", async () => {
    const files = { "buyer.js": "import { cost } from \"./price.js\";\nexport const sum = cost(1);\n" }, before = "function add(a) {\n    return a + 1;\n}\nexport function cost(a) {\n    return add(a);\n}\n";
    assert.deepEqual(await breaksOf(files, before, "export function cost(a) {\n    return a + 1;\n}\n"), []);
    assert.deepEqual(await breaksOf(files, before, "function add(a, b) {\n    return a + b;\n}\nexport function cost(a) {\n    return add(a, 1);\n}\n"), []);
});

/** `[file, before, after, what breaks in the file itself]`. */
const OWN = [
    ["price.js", "function add(a) {\n    return a;\n}\nadd(1);\n", "function add(a, b) {\n    return a + b;\n}\nadd(1);\n", ["add needs `b` -> price.js:L4"]],
    ["price.js", "function add(a) {\n    return a;\n}\nadd(1);\n", "function plus(a) {\n    return a;\n}\nadd(1);\n", ["add is gone -> price.js:L4"]],
    ["price.py", "def add(a):\n    return a\n\nadd(1)\n", "def add(a, b):\n    return a + b\n\nadd(1)\n", ["add needs `b` -> price.py:L4"]],
    ["price.py", "def add(a):\n    return a\n\nadd(1)\n", "def plus(a):\n    return a\n\nadd(1)\n", ["add is gone -> price.py:L4"]],
    ["price.go", "package price\n\nfunc add(a int) int { return a }\nvar sum = add(1)\n", "package price\n\nfunc add(a int, b int) int { return a + b }\nvar sum = add(1)\n", ["add needs `b` -> price.go:L4"]],
    ["price.luau", "local function add(a: number)\n\treturn a\nend\nadd(1)\nreturn {}\n", "local function add(a: number, b: number)\n\treturn a + b\nend\nadd(1)\nreturn {}\n", ["add needs `b` -> price.luau:L4"]],
    // The runtime can have what the file no longer defines, and a name inside a function can be another one.
    ["price.js", "function structuredClone(a) {\n    return a;\n}\nstructuredClone(1);\n", "structuredClone(1);\n", []],
    ["price.js", "function add(a) {\n    return a;\n}\nfunction run(list) {\n    return add(list);\n}\n", "function plus(a) {\n    return a;\n}\nfunction run(add) {\n    return add(1);\n}\n", []],
];

test("callers in the edited file itself are checked", async () => {
    for (const [name, before, after, expected] of OWN) assert.deepEqual(await breaksOf({ "go.mod": "module price\n" }, before, after, name), expected, after);
});
