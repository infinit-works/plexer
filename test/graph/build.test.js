/** Builds that meet unusual files, folders and accidents. */
import "../helpers/surface-helpers.js";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildGraph } from "../../src/index.js";
import { ensureFreshGraph } from "../../src/graph/refresh.js";
import { closeSqliteStores, readGraphFromSqlite } from "../../src/storage/sqlite-store.js";

const roots = [];
after(() => {
    closeSqliteStores();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function write(root, files) {
    for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
    }
}

function repository(files, { git = false } = {}) {
    const root = mkdtempSync(join(tmpdir(), "plexer-build-"));
    roots.push(root);
    write(root, files);
    if (git) execFileSync("git", ["init", "-q"], { cwd: root });
    return root;
}

const graphOf = (root) => readGraphFromSqlite(join(root, "plexer")).graph;
const pathsOf = (root) =>
    graphOf(root)
        .nodes.filter(({ kind }) => kind === "file")
        .map(({ path }) => path)
        .sort();
const linksOf = (root) =>
    graphOf(root)
        .edges.filter(({ relation }) => relation !== "contains" && relation !== "imports")
        .map(({ source, target }) => `${source} -> ${target}`)
        .sort();

const CHAIN = {
    python: (n) => [
        "a.py",
        `class B:\n    def a(self):\n        return self\nclass X(B()${".a()".repeat(n)}):\n    pass\n`,
        "a.py#X -> a.py#B.a",
    ],
    typescript: (n) => [
        "a.ts",
        `class B { a() { return this; } }\nclass X extends (new B()${".a()".repeat(n)}) {}\n`,
        "a.ts#X -> a.ts#B.a",
    ],
    "swift, with an overload": (n) => [
        "a.swift",
        `class V { func pad(_ x: Int) -> V { return self } }\nclass S {\n    func add(_ v: V) {}\n    func use() { add(V()${".pad(1)".repeat(n)}) }\n}\n`,
        "a.swift#S.use -> a.swift#S.add",
    ],
    "kotlin, a string of many parts": (n) => [
        "a.kt",
        `class S {\n    fun add(v: String) {}\n    fun add(v: Int) {}\n    fun use(s: String) { add(s${' + "a"'.repeat(n)}) }\n}\n`,
        "a.kt#S.use -> a.kt#S.add",
    ],
    "c++, with an overload": (n) => [
        "a.cpp",
        `struct V { V pad(int x) { return *this; } };\nvoid add(V v) {}\nvoid add(int v) {}\nvoid use() { add(V()${".pad(1)".repeat(n)}); }\n`,
        "a.cpp#use -> a.cpp#add",
    ],
};
for (const [name, code] of Object.entries(CHAIN)) {
    for (const count of [150, 4000]) {
        test(`a chain of ${count} calls is worked out: ${name}`, async () => {
            const [path, content, link] = code(count),
                root = repository({ [path]: content });
            assert.deepEqual((await buildGraph(root)).errors, []);
            const links = linksOf(root);
            assert.ok(links.includes(link), links.join("\n"));
            assert.ok(!links.includes(`${link}~2`));
        });
    }
}

test("functions that need each other through very many steps have an unknown result", async () => {
    const ring = Array.from({ length: 700 }, (_, i) => `def f${i}():\n    return f${(i + 1) % 700}().next()\n`).join(
        "",
    );
    const root = repository({
        "a.py": `${ring}class V:\n    def go(self):\n        pass\ndef two():\n    f0().go()\n    V().go()\n`,
    });
    assert.deepEqual((await buildGraph(root)).errors, []);
    const links = linksOf(root);
    assert.equal(links.length, 703);
    for (const link of ["a.py#f699 -> a.py#f0", "a.py#two -> a.py#f0", "a.py#two -> a.py#V.go"])
        assert.ok(links.includes(link), link);
});

test("long sums, unions and else-ifs are read", async () => {
    const one = "export function one() { return 1; }\n";
    const root = repository({
        "sum.py": `def one():\n    return 1\ndef use():\n    return one()${" + 1".repeat(5000)}\n`,
        "union.ts": `export class One {}\nexport type U = One${' | "x"'.repeat(5000)};\n`,
        "else.js": `${one}export function use(x) { if (x) one();${" else if (x) one();".repeat(3000)} }\n`,
    });
    assert.deepEqual((await buildGraph(root)).errors, []);
    assert.deepEqual(linksOf(root), [
        "else.js#use -> else.js#one",
        "sum.py#use -> sum.py#one",
        "union.ts#U -> union.ts#One",
    ]);
});

test("a file whose uses can't be read keeps its definitions and imports", async () => {
    const root = repository({
        "a.py": `import b\nclass V:\n    def pad(self):\n        return self\ndef use():\n    v = V()\n${"    v = v.pad()\n".repeat(20000)}    return v\n`,
        "b.py": "from a import V\ndef make():\n    return V()\n",
    });
    const { errors } = await buildGraph(root),
        { edges } = graphOf(root);
    assert.match(errors.join(), /^a\.py: indexed without its uses/);
    assert.ok(
        edges.some(({ source, target, relation }) => relation === "imports" && source === "a.py" && target === "b.py"),
    );
    assert.deepEqual(linksOf(root), ["b.py#make -> a.py#V"]);
});

test("a path with # has links like any other", async () => {
    const root = repository({
        "c#/x.py": "def alpha():\n    pass\ndef beta():\n    alpha()\n",
        "c#/A.cs": "class A {\n    void One() {}\n    void Two() { One(); }\n}\n",
        "c#/b#.py": "from x import alpha\ndef gamma():\n    alpha()\n",
    });
    await buildGraph(root);
    assert.deepEqual(linksOf(root), [
        "c#/A.cs#A.Two -> c#/A.cs#A.One",
        "c#/b#.py#gamma -> c#/x.py#alpha",
        "c#/x.py#beta -> c#/x.py#alpha",
    ]);
});

for (const [ignores, git] of [
    [".gitignore", false],
    [".gitignore", true],
    [".git/info/exclude", true],
]) {
    test(`a refresh follows a change of ${ignores}, ${git ? "with" : "without"} git`, async () => {
        const root = repository(
            { "src/lib/a.js": "export function hello() {}\n", "src/b.js": "export function other() {}\n" },
            { git },
        );
        write(root, { [ignores]: "none\n" });
        await buildGraph(root);
        write(root, { [ignores]: "src/lib\n" });
        await ensureFreshGraph(root);
        assert.deepEqual(pathsOf(root), ["src/b.js"]);
        write(root, { [ignores]: "none\n" });
        await ensureFreshGraph(root);
        assert.deepEqual(pathsOf(root), ["src/b.js", "src/lib/a.js"]);
    });
}

const LONG_FILE = Array.from(
    { length: 5000 },
    (_, i) => `export function f${i}(a: number) { return a + ${i}; }\n`,
).join("");
test("a file whose parser ran out of time is read by the next build", async () => {
    const root = repository({ "a.ts": LONG_FILE });
    const buildInHaste = async () => {
        process.env.PLEXER_PARSE_TIMEOUT_MS = "1";
        try {
            return (await buildGraph(root)).errors.length;
        } finally {
            delete process.env.PLEXER_PARSE_TIMEOUT_MS;
        }
    };
    assert.deepEqual([await buildInHaste(), await buildInHaste(), await buildInHaste()], [1, 1, 0]); // Some files always take too long.
    write(root, { "a.ts": `${LONG_FILE}\n` });
    assert.equal(await buildInHaste(), 1);
    assert.equal((await ensureFreshGraph(root)).refreshed, false); // Not before every query.
    assert.deepEqual((await buildGraph(root)).errors, []);
    assert.ok(graphOf(root).nodes.some(({ id }) => id === "a.ts#f1"));
});

test("a build goes on when its processes are killed", async () => {
    const files = Object.fromEntries(
        Array.from({ length: 80 }, (_, i) => [`f${i}.js`, `export function f${i}() {}\n`]),
    );
    const root = repository(files),
        killer = join(
            repository({
                "kill.cjs":
                    "if (process.argv[1].endsWith('extract-worker.js')) process.kill(process.pid, 'SIGKILL');\n",
            }),
            "kill.cjs",
        );
    const { NODE_OPTIONS, PLEXER_WORKERS } = process.env;
    Object.assign(process.env, { NODE_OPTIONS: `--require ${killer}`, PLEXER_WORKERS: "2" });
    try {
        assert.deepEqual((await buildGraph(root)).errors, []);
    } finally {
        for (const [name, value] of Object.entries({ NODE_OPTIONS, PLEXER_WORKERS }))
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
    }
    assert.equal(pathsOf(root).length, 80);
});

const FOLDERS = {
    "go/build/build.go": "package build\n",
    "src/com/acme/target/Target.java": "class Target {}\n",
    "pkg/out/out.go": "package out\n",
    "build/made.js": "f();\n",
    "app/package.json": "{}",
    "app/build/made.js": "f();\n",
    "crates/one/Cargo.toml": '[package]\nname = "one"\n',
    "crates/one/target/debug/build/one/out/made.rs": "fn f() {}\n",
    "src/node_modules/a/index.js": "f();\n",
    "src/vendor/a.go": "package a\n",
    "src/dist/a.js": "f();\n",
};
const PACKAGES = ["go/build/build.go", "pkg/out/out.go", "src/com/acme/target/Target.java"];
for (const git of [false, true]) {
    test(`a folder such as build is left out beside a manifest only, ${git ? "with" : "without"} git`, async () => {
        const root = repository(FOLDERS, { git });
        await buildGraph(root);
        assert.deepEqual(pathsOf(root), PACKAGES);
        rmSync(join(root, "app/package.json"));
        await ensureFreshGraph(root);
        assert.deepEqual(pathsOf(root), ["app/build/made.js", ...PACKAGES]);
        write(root, { "app/package.json": "{}", "go/build/more.go": "package build\n" });
        await ensureFreshGraph(root);
        assert.deepEqual(pathsOf(root), [PACKAGES[0], "go/build/more.go", ...PACKAGES.slice(1)]);
    });
}
