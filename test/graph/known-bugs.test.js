import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores, readGraphFromSqlite } from "../../src/storage/sqlite-store.js";

const roots = [];

after(() => {
    closeSqliteStores();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), content);
    }
}

function makeRepo(files) {
    const root = mkdtempSync(join(tmpdir(), "plexer-known-bugs-"));
    roots.push(root);
    writeFiles(root, files);
    return root;
}

async function buildEdges(root, opts) {
    const result = await buildGraph(root, opts);
    const { graph } = readGraphFromSqlite(join(root, "plexer"));
    return { result, edges: graph.edges };
}

/** Sorted targets of one symbol's edges with one of the given relations. */
async function targets(files, source, ...relations) {
    const { edges } = await buildEdges(makeRepo(files));
    return edges
        .filter((e) => e.source === source && relations.includes(e.relation))
        .map((e) => e.target)
        .sort();
}

describe("calls to external packages", () => {
    const PY_GET = { "store/cache.py": "def get(key):\n    return key\n" };
    const PHP_FN = { "store/cache.php": "<?php\nnamespace Store;\nfunction describe_type($v) { return $v; }\n" };
    const pyMain = (module) => ({ "app/main.py": `from ${module} import get\n\ndef run():\n    return get("u")\n` });
    const phpMain = (ns) => ({
        "app/main.php": `<?php\nnamespace App;\nuse function ${ns}\\describe_type;\nfunction run() { return describe_type(1); }\n`,
    });
    const COPY = { "store/tree.js": "export function copyTree(from) { return from; }\n" };
    const jsMain = (spec) => ({
        "app/main.js": `import * as fsx from '${spec}';\nexport function run() { return fsx.copyTree(1); }\n`,
    });
    const CLIENT = { "store/client.ts": "export class Client { connect() { return 1; } }\n" };
    const tsMain = (spec) => ({
        "app/main.ts": `import { Client } from '${spec}';\nexport function run() { const c = new Client(); return c.connect(); }\n`,
    });

    test("imports from the repo resolve", async () => {
        assert.deepEqual(await targets({ ...PY_GET, ...pyMain("store.cache") }, "app/main.py#run", "calls"), [
            "store/cache.py#get",
        ]);
        assert.deepEqual(await targets({ ...PHP_FN, ...phpMain("Store") }, "app/main.php#run", "calls"), [
            "store/cache.php#describe_type",
        ]);
        assert.deepEqual(await targets({ ...COPY, ...jsMain("../store/tree.js") }, "app/main.js#run", "calls"), [
            "store/tree.js#copyTree",
        ]);
        assert.deepEqual(await targets({ ...CLIENT, ...tsMain("../store/client") }, "app/main.ts#run", "calls"), [
            "store/client.ts#Client",
            "store/client.ts#Client.connect",
        ]);
    });

    test("python: an external function does not link to a repo function", async () => {
        assert.deepEqual(await targets({ ...PY_GET, ...pyMain("requests") }, "app/main.py#run", "calls"), []);
    });

    for (const file of ["config.ts", "config/index.js"]) {
        test(`python: a module does not link to ${file}`, async () => {
            const files = { [file]: "export const port = 1;\n", "app.py": "import config\nprint(config.port)\n" };
            assert.deepEqual(await targets(files, "app.py", "imports", "references"), ["config"]);
        });
    }

    test("php: an external function does not link to a repo function", async () => {
        assert.deepEqual(await targets({ ...PHP_FN, ...phpMain("GuzzleHttp") }, "app/main.php#run", "calls"), []);
    });

    test("js: a call on an external namespace does not link to a repo function", async () => {
        assert.deepEqual(await targets({ ...COPY, ...jsMain("fs-extra") }, "app/main.js#run", "calls"), []);
    });

    test("ts: a method of an external class does not link to a repo class", async () => {
        assert.deepEqual(await targets({ ...CLIENT, ...tsMain("pg") }, "app/main.ts#run", "calls"), []);
    });
});

describe("typescript type references", () => {
    const typeTargets = (source, code) =>
        targets(
            {
                "order.ts": "export interface Order { id: string }\n",
                "use.ts": `import type { Order } from './order';\n${code}\n`,
            },
            source,
            "references",
        );
    const expected = ["order.ts#Order"];

    test("variable and class field types are linked", async () => {
        assert.deepEqual(
            await typeTargets("use.ts#run", 'export function run() { const o: Order = { id: "1" }; return o; }'),
            expected,
        );
        assert.deepEqual(await typeTargets("use.ts#Cart.order", "export class Cart { order: Order; }"), expected);
    });

    test("parameter types are linked", async () => {
        assert.deepEqual(await typeTargets("use.ts#run", "export function run(o: Order) { return 1; }"), expected);
    });

    test("return types are linked", async () => {
        assert.deepEqual(
            await typeTargets("use.ts#run", 'export function run(): Order { return { id: "1" }; }'),
            expected,
        );
    });

    for (const [name, code] of [
        ["interface member types are linked", "export interface Cart { order: Order }"],
        ["type alias bodies are linked", "export type Cart = Order | null;"],
    ]) {
        test(name, async () => {
            const { edges } = await buildEdges(
                makeRepo({
                    "order.ts": "export interface Order { id: string }\n",
                    "use.ts": `import type { Order } from './order';\n${code}\n`,
                }),
            );
            const found = edges
                .filter((e) => e.relation === "references" && e.source.startsWith("use.ts#Cart"))
                .map((e) => e.target);
            assert.deepEqual(found, expected);
        });
    }
});

test("ts: a type and a value with the same name stay apart", async () => {
    const { edges } = await buildEdges(
        makeRepo({
            "shape.ts":
                "export interface Shape { area(): number }\nexport const Shape = { make() { return null; } };\n",
            "use.ts":
                "import { Shape } from './shape';\nexport function make() { return Shape; }\nexport function area(shape: Shape) { return shape.area(); }\n",
        }),
    );
    const found = edges
        .filter((e) => e.source.startsWith("use.ts#"))
        .map((e) => `${e.source} -> ${e.target}`)
        .sort();
    assert.deepEqual(found, [
        "use.ts#area -> shape.ts#Shape",
        "use.ts#area -> shape.ts#Shape.area",
        "use.ts#make -> shape.ts#Shape~2",
    ]);
});

describe("renamed base classes", () => {
    const ts = (spec, base) => ({
        "base.ts": "export class Base { run() { return 1; } }\n",
        "child.ts": `import { ${spec} } from './base';\nexport class Child extends ${base} {}\n`,
    });
    const py = (spec, base) => ({
        "base.py": "class Base:\n    def run(self):\n        return 1\n",
        "child.py": `from base import ${spec}\n\nclass Child(${base}):\n    pass\n`,
    });

    test("a base class imported by its own name is linked", async () => {
        assert.deepEqual(await targets(ts("Base", "Base"), "child.ts#Child", "extends"), ["base.ts#Base"]);
        assert.deepEqual(await targets(py("Base", "Base"), "child.py#Child", "extends"), ["base.py#Base"]);
    });

    test("ts: a renamed base class is linked", async () => {
        assert.deepEqual(await targets(ts("Base as B", "B"), "child.ts#Child", "extends"), ["base.ts#Base"]);
    });

    test("python: a renamed base class is linked", async () => {
        assert.deepEqual(await targets(py("Base as B", "B"), "child.py#Child", "extends"), ["base.py#Base"]);
    });
});

describe("two classes with the same name", () => {
    const USE = "import { Widget } from './widget';\nexport function use(w: Widget) { return w.draw(); }\n";
    const DIRECT = {
        "a/widget.ts": "export class Widget { draw() { return 1; } }\n",
        "b/widget.ts": "export class Widget { draw() { return 2; } }\n",
        "b/use.ts": USE,
    };
    const INHERITED = {
        "a/base.ts": "export class BaseA { draw() { return 1; } }\n",
        "a/widget.ts": "import { BaseA } from './base';\nexport class Widget extends BaseA {}\n",
        "b/base.ts": "export class BaseB { draw() { return 2; } }\n",
        "b/widget.ts": "import { BaseB } from './base';\nexport class Widget extends BaseB {}\n",
        "a/use.ts": USE,
        "b/use.ts": USE,
    };

    test("a method defined on both classes resolves to the imported one", async () => {
        assert.deepEqual(await targets(DIRECT, "b/use.ts#use", "calls"), ["b/widget.ts#Widget.draw"]);
    });

    test("an inherited method resolves when the class name is unique", async () => {
        const files = Object.fromEntries(Object.entries(INHERITED).filter(([path]) => path.startsWith("b/")));
        assert.deepEqual(await targets(files, "b/use.ts#use", "calls"), ["b/base.ts#BaseB.draw"]);
    });

    test("an inherited method uses the parent of the imported class", async () => {
        const { edges } = await buildEdges(makeRepo(INHERITED));
        const calls = edges
            .filter((e) => e.relation === "calls")
            .map((e) => `${e.source} -> ${e.target}`)
            .sort();
        assert.deepEqual(calls, ["a/use.ts#use -> a/base.ts#BaseA.draw", "b/use.ts#use -> b/base.ts#BaseB.draw"]);
    });

    test("subclasses of the other class are not call targets", async () => {
        const files = {
            ...DIRECT,
            "a/big.ts":
                "import { Widget } from './widget';\nexport class Big extends Widget { draw() { return 3; } }\n",
        };
        assert.deepEqual(await targets(files, "b/use.ts#use", "calls"), ["b/widget.ts#Widget.draw"]);
    });
});

describe("incremental build", () => {
    const FILES = {
        "a.js": "import { b } from './b.js';\nexport function a(q) { b(); return q.flushQueue(); }\n",
        "b.js": "export function b() {\n    return 1;\n}\n",
        "c.js": "export class C { flushQueue() { return 1; } }\n",
        "d.js": "export class D { flushQueue() { return 2; } }\n",
    };
    const edgeList = (edges) => edges.map((e) => `${e.source} ${e.relation} ${e.target} ${e.confidence}`).sort();

    async function incrementalAndCold(change) {
        const root = makeRepo(FILES);
        await buildGraph(root);
        writeFiles(root, change);
        const incremental = await buildEdges(root);
        assert.equal(incremental.result.parsed, 1);
        const cold = await buildEdges(makeRepo({ ...FILES, ...change }), { skipSeed: true });
        assert.ok(!cold.result.seededFrom);
        return { incremental: edgeList(incremental.edges), cold: edgeList(cold.edges) };
    }

    test("a changed function body gives the same edges as a cold build", async () => {
        const { incremental, cold } = await incrementalAndCold({
            "b.js": "export function b() {\n    return Math.max(1, 2);\n}\n",
        });
        assert.deepEqual(incremental, cold);
    });

    test("a new import gives the same edges as a cold build", async () => {
        const { incremental, cold } = await incrementalAndCold({
            "b.js": "import { C } from './c.js';\nexport function b() {\n    return C.name;\n}\n",
        });
        assert.deepEqual(incremental, cold);
    });
});

describe("go interfaces", () => {
    const goFiles = (extra) => ({
        "go.mod": "module example.com/app\n\ngo 1.21\n",
        "store.go": `package app

type Store interface {
	Save(key string) error
}

type Disk struct{}

func (d Disk) Save(key string) error { return nil }

type Game struct{}

${extra}

func Run(s Store) { s.Save("a") }
`,
    });

    test("a type without the method is not an implementation", async () => {
        assert.deepEqual(
            await targets(goFiles("func (g Game) Load(slot int) bool { return true }"), "store.go#Run", "calls"),
            ["store.go#Disk.Save", "store.go#Store.Save"],
        );
    });

    test("a type whose method has another signature is not an implementation", {
        todo: "Go interface matching compares method names only and ignores their signatures.",
    }, async () => {
        assert.deepEqual(
            await targets(
                goFiles("func (g Game) Save(slot int, now bool) bool { return true }"),
                "store.go#Run",
                "calls",
            ),
            ["store.go#Disk.Save", "store.go#Store.Save"],
        );
    });
});

describe("receiver types of local variables", () => {
    const TS = { "kinds.ts": "export class One { go() { return 1; } }\nexport class Two { go() { return 2; } }\n" };
    const PY = {
        "kinds.py":
            "class One:\n    def go(self):\n        return 1\n\nclass Two:\n    def go(self):\n        return 2\n",
    };
    const methodCalls = async (files, source) =>
        (await targets(files, source, "calls")).filter((id) => id.endsWith(".go"));
    const tsCalls = (body) =>
        methodCalls(
            {
                ...TS,
                "use.ts": `import { One, Two } from './kinds';\nexport function run(flag: boolean) { ${body} }\n`,
            },
            "use.ts#run",
        );
    const pyCalls = (body) =>
        methodCalls(
            {
                ...PY,
                "use.py": `from kinds import One, Two\n\ndef run():\n${body.map((line) => `    ${line}\n`).join("")}`,
            },
            "use.py#run",
        );

    test("a local with one type resolves", async () => {
        assert.deepEqual(await tsCalls("const x = new One(); const y = new Two(); return x.go();"), [
            "kinds.ts#One.go",
        ]);
        assert.deepEqual(await pyCalls(["x = One()", "y = Two()", "x.go()"]), ["kinds.py#One.go"]);
    });

    test("a shadowing variable in a nested named function has no effect", async () => {
        assert.deepEqual(
            await tsCalls("const x = new One(); function inner() { const x = new Two(); return x; } return x.go();"),
            ["kinds.ts#One.go"],
        );
    });

    test("a shadowing variable in an inner block has no effect", async () => {
        assert.deepEqual(await tsCalls("const x = new One(); if (flag) { const x = new Two(); } return x.go();"), [
            "kinds.ts#One.go",
        ]);
    });

    test("ts: a call after a reassignment uses the new type", async () => {
        assert.deepEqual(await tsCalls("let x = new One(); x = new Two(); return x.go();"), ["kinds.ts#Two.go"]);
    });

    test("python: a later reassignment does not change an earlier call", async () => {
        assert.deepEqual(await pyCalls(["x = One()", "x.go()", "x = Two()"]), ["kinds.py#One.go"]);
    });
});

test("a folder written in parts is linked", {
    todo: 'join(here, "..", "src") gives no link, although new URL("../src/", import.meta.url) does.',
}, async () => {
    const files = {
        "src/a.js": "export const a = 1;\n",
        "test/run.js":
            'import { join } from "node:path";\nexport const DIR = join(import.meta.dirname, "..", "src");\n',
    };
    assert.deepEqual(await targets(files, "test/run.js", "asset_link"), ["src/"]);
});

test("a command that runs a Go program is linked to it", {
    todo: "A workflow, Makefile, or doc with `go run cmd/tool/main.go` gives no link.",
}, async () => {
    const files = {
        "go.mod": "module ex\n",
        "cmd/tool/main.go": "package main\n\nfunc main() {}\n",
        Makefile: "x:\n\tgo run cmd/tool/main.go --dry-run\n",
    };
    assert.deepEqual(await targets(files, "Makefile", "manifest_link", "workflow_link"), ["cmd/tool/main.go"]);
});

describe("go: names shared with other scopes and packages", () => {
    const go = (body, imports = "") => ({
        "go.mod": "module ex\n",
        "store.go":
            "package ex\n\ntype Shelf struct{}\n\nfunc NewShelf() *Shelf { return &Shelf{} }\n\nfunc (s *Shelf) Put(k string) {}\n\ntype Names []string\n\nfunc (n Names) TrimSpace(s string) string { return s }\n",
        "use.go": `package ex\n${imports}\nfunc Run() {\n${body.map((line) => `\t${line}\n`).join("")}}\n`,
    });
    const used = async (...args) =>
        (await targets(go(...args), "use.go#Run", "calls", "references")).filter((id) => id !== "store.go#NewShelf");

    test("a method call on a local variable is linked", async () => {
        assert.deepEqual(await used(["s := NewShelf()", 's.Put("a")', "func(n int) {}(1)"]), ["store.go#Shelf.Put"]);
    });

    test("a closure parameter does not hide the outer variable", async () => {
        assert.deepEqual(await used(["s := NewShelf()", 's.Put("a")', "func(s int) {}(1)"]), ["store.go#Shelf.Put"]);
    });

    test("a call into the standard library does not link to a repo method", async () => {
        assert.deepEqual(await used(['strings.TrimSpace(" a ")'], '\nimport "strings"\n'), []);
    });

    test("a struct literal is linked to its type", async () => {
        assert.deepEqual(await used(["s := Shelf{}", "_ = s"]), ["store.go#Shelf"]);
    });
});

test('typescript: members that start with "<" do not hide the types after them', async () => {
    const member = (n) =>
        `  // Route ${n}\n  <P extends string, R = any>(\n    path: P,\n    ...handlers: [H<P, R>, H<P>]\n  ): Router<S & Schema<'get', P, R>>\n`;
    const root = makeRepo({
        "types.ts": `export interface Handler {\n${member(1)}${member(2)}${member(3)}}\n\nexport type Result<T> = { value: T }\n`,
    });
    await buildGraph(root);
    const { graph } = readGraphFromSqlite(join(root, "plexer"));
    assert.equal(graph.nodes.find((n) => n.id === "types.ts#Result")?.span, "L19-L19");
});

test("a Swift type can have a name that every JavaScript object has", async () => {
    const code = "struct constructor<T> { func one() {} }\nextension constructor { func two() { one() } }\n";
    const { result, edges } = await buildEdges(makeRepo({ "a.swift": code }));
    assert.deepEqual(result.errors, []);
    assert.ok(edges.some((e) => e.relation === "calls" && e.target === "a.swift#constructor.one"));
});
