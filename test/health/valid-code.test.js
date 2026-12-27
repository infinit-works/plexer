import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { runHealthScan } from "../../src/health/index.js";
import { writeFiles } from "../helpers/fixture.js";
import { initGitCommit, makeTrackedTempDir } from "../helpers/git-fixture.js";

async function scan(root, options = {}) {
    await buildGraph(root, { graphOnly: true });
    const { findings } = await runHealthScan(root, { save: false, noGit: true, ...options });
    return (rule) => findings.filter((f) => f.rule === rule).map((f) => `${f.file}:${f.symbol ?? f.line}`);
}

async function scanFiles(t, files) {
    const root = makeTrackedTempDir(t);
    writeFiles(root, files);
    return scan(root);
}

test("a syntax error is what the last commit did not have", async (t) => {
    const root = makeTrackedTempDir(t);
    writeFiles(root, {
        // Valid Bash that the grammar cannot read.
        "names.sh": "names=(\n  {{,us-}ascii,arabic,chinese,cyrillic,greek{,8},hebrew,korean}\n)\n",
        "src/index.ts": 'export type * from "./types";\n',
        "src/types.ts": "export type Id = string;\n",
    });
    initGitCommit(root);
    assert.deepEqual((await scan(root, { noGit: false }))("syntax_error"), []);
    writeFiles(root, { "src/types.ts": "export type Id = = string;\n" });
    assert.deepEqual((await scan(root, { noGit: false }))("syntax_error"), ["src/types.ts:1"]);
});

test("a test is hollow only if nothing it runs can fail on a wrong result", async (t) => {
    const found = await scanFiles(t, {
        "src/add.ts": "export const add = (a: number, b: number) => a + b;\n",
        "test/add.test.ts": `import { expectTypeOf, it } from "vitest";
import { add } from "../src/add";
function compare(a: number, b: number) { if (a !== b) throw new Error("differs"); }
const both = (a: number) => compare(add(a, 1), a + 1);
it("through helpers", () => { both(1); });
it("a type", () => { expectTypeOf<number>(); });
it("a type error", () => {
    // @ts-expect-error a string is no number
    add("1", 2);
});
it("a quote in a template", () => { const text = \`I'm here\`; checkText(text); });
it("nothing", () => { add(1, 2); });
`,
        "tests/conftest.py":
            "def test_apps(monkeypatch):\n    monkeypatch.start()\n    yield\n    monkeypatch.stop()\n",
        "tests/test_page.py":
            'def test_page(app):\n    def test_index():\n        return "index"\n    assert app(test_index)\n\ndef test_nothing(app):\n    app()\n',
        "page_test.go":
            'package page\n\nfunc TestPage(t *testing.T) {\n\tt.Run("a", func(t *testing.T) {\n\t\tcheckPage(t, "a")\n\t})\n}\n',
    });
    assert.deepEqual(found("hollow_test").sort(), ["test/add.test.ts:nothing", "tests/test_page.py:test_nothing"]);
});

test("code that something else reaches is not dead", async (t) => {
    const found = await scanFiles(t, {
        "package.json": JSON.stringify({
            name: "kit",
            exports: { ".": "./dist/index.js", "./utils/*": "./dist/utils/*.js" },
            scripts: { start: "node src/main.js" },
        }),
        "src/index.js": "export function open() { return 1; }\n",
        "src/utils/url.js": "export function join(a, b) { return a + b; }\n",
        "src/tags.js": "export const title = () => 1;\nexport const meta = () => 2;\n",
        "src/main.js": 'import * as tags from "./tags.js";\nimport { used } from "./parts.js";\nused(tags["title"]);\n',
        "src/parts.js": "export function used(v) { return v; }\nexport function forgotten() { return 3; }\n",
        "src/lost.js": "export function lost() { return 4; }\n",
        "packages/plugin/package.json": JSON.stringify({ name: "plugin", main: "./dist/plugin.js" }),
        "packages/plugin/src/plugin.js": "export function plug() { return 5; }\n",
        "examples/hello/run.js": "export function hello() { return 6; }\n",
        "web/routes.py":
            'from web.app import app\n\n@app.route("/")\ndef index():\n    return ""\n\ndef unused():\n    return ""\n',
        "web/app.py": "app = object()\n",
        "web/__main__.py": "import web.routes\n",
        "mux/mux.go": "package mux\n\n// Route adds a route.\nfunc Route() {}\n",
        "crates/core/src/lib.rs":
            "pub struct A;\nimpl Iterator for A { type Item = u8; fn next(&mut self) -> Option<u8> { None } }\n#[test]\nfn works() {}\npub fn api() {}\n",
        "ci/utils.sh": "host() {\n  echo linux\n}\n",
    });
    assert.deepEqual(found("dead_module"), ["src/lost.js:lost.js"]);
    assert.deepEqual(found("dead_export").sort(), ["src/parts.js:forgotten", "web/routes.py:unused"]);
    assert.deepEqual([...found("dead_symbol"), ...found("over_exported")], []);
});

test("a file many others import is untested only if no test reaches it", async (t) => {
    const users = (name) =>
        Object.fromEntries(
            [1, 2, 3, 4].map((n) => [
                `src/${name}${n}.js`,
                `import { ${name} } from "./${name}.js";\nexport const ${name}${n} = () => ${name}(${n});\n`,
            ]),
        );
    const found = await scanFiles(t, {
        "src/reached.js": "export const reached = (n) => n;\n",
        ...users("reached"),
        "src/missed.js": "export const missed = (n) => n;\n",
        ...users("missed"),
        "test/one.test.js":
            'import { reached1 } from "../src/reached1.js";\nimport assert from "node:assert";\nassert.equal(reached1(), 1);\n',
    });
    assert.deepEqual(found("untested_hub"), ["src/missed.js:missed.js"]);
});

test("documentation, abstract methods and explained choices are not slop", async (t) => {
    const found = await scanFiles(t, {
        "go/time.go": "package clock\n\n// Unix epoch time value\nvar unixEpochTimeValue = 0\n",
        "src/a.rs": "/// Send a quit message now.\nfn send_quit_message_now() {}\n",
        "src/a.js": `export function start(items) {
    // Here we walk the list backwards, because removing an entry
    // moves everything that follows it.
    for (const item of items) item.stop();
    // count total items
    const countTotalItems = items.length;
    return countTotalItems;
}
const isName = (text) => /^[a-z]+$/.test(text);
export function read(text) {
    try { return isName(text) ? JSON.parse(text) : text; } catch { /* plain text */ return null; }
}
export function later() { throw new Error("Not implemented yet"); }
`,
        "src/base.py": `class Base:
    def load(self):
        raise NotImplementedError()

    def save(self):
        raise NotImplementedError("TODO")

def read(value):
    try:
        return int(value)
    except Exception:
        # Not a number.
        pass
`,
    });
    assert.deepEqual(found("restating_comment"), ["src/a.js:5"]);
    assert.deepEqual(found("placeholder_stub").sort(), ["src/a.js:later", "src/base.py:save"]);
    for (const rule of ["ai_slop_comment", "passthrough_wrapper", "empty_catch", "fallback_masking"])
        assert.deepEqual(found(rule), [], rule);
});

test("packages from a Deno import map are declared, and a script may end with an async call", async (t) => {
    const found = await scanFiles(t, {
        "package.json": JSON.stringify({ name: "kit" }),
        "deno/deno.json": '{\n  // a comment\n  "imports": { "@std/assert": "jsr:@std/assert@1" }\n}\n',
        "deno/a.test.ts":
            'import { assertEquals } from "@std/assert";\nimport { other } from "@std/other";\nassertEquals(1, other);\n',
        "src/run.js":
            "async function main() { return 1; }\nasync function save() { return 2; }\nexport function run() {\n    save();\n}\nmain();\n",
    });
    assert.deepEqual(found("phantom_dep"), ["deno/a.test.ts:@std/other"]);
    assert.deepEqual(found("floating_promise"), ["src/run.js:save"]);
});
