/** Links that need the type of a value, in small projects. `test/fixtures/languages` covers each language as a whole. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores, readGraphFromSqlite } from "../../src/storage/sqlite-store.js";

const roots = [];
after(() => {
    closeSqliteStores();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function project(files) {
    const root = mkdtempSync(join(tmpdir(), "plexer-types-"));
    roots.push(root);
    for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
    }
    return root;
}

/** The calls of a definition, each with how certain it is. */
async function links(files, source) {
    const root = project(files);
    await buildGraph(root);
    return readGraphFromSqlite(join(root, "plexer"))
        .graph.edges.filter((e) => e.relation === "calls" && e.source === source)
        .map((e) => `${e.target.split("#")[1]} ${e.confidence}`)
        .sort();
}

const calls = async (files, source) => (await links(files, source)).map((link) => link.split(" ")[0]);

test("a new variable can use the one with the same name before it", async () => {
    const files = {
        "a.py": "class Draft:\n    def trim(self) -> 'Page': ...\nclass Page:\n    def save(self): ...\ndef run(x: Draft):\n    x = x.trim()\n    x.save()\n",
        "b.go": "package b\n\ntype Draft struct{}\n\nfunc (d *Draft) Trim() *Page { return nil }\n\ntype Page struct{}\n\nfunc (p *Page) Save() {}\n\nfunc Run(x *Draft) {\n\tif true {\n\t\tx := x.Trim()\n\t\tx.Save()\n\t}\n}\n",
        "src/lib.rs":
            "pub struct Draft;\nimpl Draft { fn trim(self) -> Page { Page } }\npub struct Page;\nimpl Page { fn save(self) {} }\npub fn run(x: Draft) { let x = x.trim(); x.save(); }\n",
    };
    assert.deepEqual(await calls(files, "a.py#run"), ["Draft.trim", "Page.save"]);
    assert.deepEqual(await calls(files, "b.go#Run"), ["Draft.Trim", "Page.Save"]);
    assert.deepEqual(await calls(files, "src/lib.rs#run"), ["Draft.trim", "Page.save"]);
});

test("rust: code in the arguments of a macro is linked", async () => {
    const files = {
        "src/lib.rs":
            '#[macro_use]\nmod log;\npub struct Page;\nimpl Page { pub fn size(&self) -> usize { 1 } }\npub fn check(page: &Page) { assert_eq!(page.size(), vec![one()][0]); note!(one()); }\npub fn one() -> usize { 1 }\nmod tests {\n    thread_local!(static A: u8 = 1);\n    pub fn inner() { println!("{}", super::one()); }\n}\n',
        "src/log.rs": 'macro_rules! note { ($e:expr) => { println!("{}", $e) }; }\npub fn note() {}\n',
    };
    assert.deepEqual(await calls(files, "src/lib.rs#check"), ["Page.size", "note", "one"]);
    assert.deepEqual(await calls(files, "src/lib.rs#inner"), ["one"]);
});

test("rust: super and crate follow the mod declarations", async () => {
    const files = {
        "Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\n',
        "src/lib.rs": "pub mod shapes;\npub fn helper() {}\n",
        "src/shapes/mod.rs": "mod circle;\npub use circle::Circle;\npub fn area() {}\n",
        "src/shapes/circle.rs":
            "pub struct Circle;\nimpl Circle { pub fn draw(&self) { super::area(); super::super::helper(); crate::helper(); } }\n",
        "tests/main.rs": "mod util;\nfn run() { util::setup().draw(); }\n",
        "tests/util.rs":
            "pub fn setup() -> app::shapes::Circle { crate::done(); app::shapes::Circle }\npub fn helper() {}\n",
    };
    assert.deepEqual(await calls(files, "src/shapes/circle.rs#Circle.draw"), ["area", "helper"]);
    assert.deepEqual(await calls(files, "tests/main.rs#run"), ["Circle.draw", "setup"]);
});

test("rust: a trait gives its methods to a type of another file", async () => {
    const files = {
        "src/lib.rs": "mod shape;\nmod circle;\nmod draw;\n",
        "src/shape.rs": "pub trait Shape { fn area(&self) -> f64; fn twice(&self) -> f64 { self.area() * 2.0 } }\n",
        "src/circle.rs": "pub struct Circle;\n",
        "src/draw.rs":
            "use crate::{circle::Circle, shape::Shape};\nimpl Shape for Circle { fn area(&self) -> f64 { 1.0 } }\nfn run(c: Circle, all: Vec<Box<dyn Shape>>) { c.twice(); for one in all.iter() { one.area(); } }\n",
    };
    assert.deepEqual(await calls(files, "src/draw.rs#run"), ["Circle.area", "Shape.area", "Shape.twice"]);
});

test("a call on a named class does not reach the methods of its subclasses", async () => {
    const files = {
        "a.py": "class Base:\n    @classmethod\n    def make(cls): return cls.build()\n    @classmethod\n    def build(cls): ...\nclass Page(Base):\n    @classmethod\n    def build(cls): ...\ndef run():\n    Base.build()\n",
    };
    assert.deepEqual(await calls(files, "a.py#run"), ["Base.build"]);
    assert.deepEqual(await calls(files, "a.py#Base.make"), ["Base.build", "Page.build"]);
});

test("c#: the namespaces and names of a global using", async () => {
    const files = {
        "app/Usings.cs": "global using Shop.Models;\nglobal using Letter = Shop.Mail.Message;\n",
        "app/Models.cs": "namespace Shop.Models;\npublic class User { public void Close() { } }\n",
        "app/Mail.cs": "namespace Shop.Mail;\npublic class Message { public void Send() { } }\n",
        "app/web/Page.cs": "class Page { void Run(User user) { user.Close(); new Letter().Send(); } }\n",
        "other/User.cs": "namespace Other;\nclass User { public void Close() { } }\n",
    };
    assert.deepEqual(await calls(files, "app/web/Page.cs#Page.Run"), ["Message", "Message.Send", "User.Close"]);
});

test("r: a package of the repository is known by the name in its manifest", async () => {
    const files = {
        "pkg/DESCRIPTION": "Package: tidyshop\nVersion: 1.0\n",
        "pkg/R/price.R": "price <- function(x) x\nfilter <- function(x) x\n",
        "pkg/tests/testthat/helper-data.R": "make_order <- function() list()\n",
        "pkg/tests/testthat/test-price.R": "library(tidyshop)\ncheck <- function() price(make_order())\n",
        "scripts/other.R": "check <- function(x) {\n  tidyshop::price(x)\n  dplyr::filter(x)\n  price(x)\n}\n",
    };
    assert.deepEqual(await calls(files, "pkg/tests/testthat/test-price.R#check"), ["make_order", "price"]);
    assert.deepEqual(await calls(files, "scripts/other.R#check"), ["price"]);
});

test("c: only a definition that a file includes, or the one behind a declaration", async () => {
    const files = {
        "include/store.h": "int store_open(int mode);\nint store_close(void);\n",
        "src/store.c":
            '#include "../include/store.h"\nstatic int check_mode(int mode) { return mode; }\nint store_open(int mode) { return check_mode(mode); }\nint store_close(void) { return 0; }\nint open(int mode) { return mode; }\n',
        "test/store.c": "int store_open(int mode) { return 0; }\nint check_mode(int mode) { return 0; }\n",
        "src/main.c":
            '#include "../include/store.h"\n#include <fcntl.h>\nint run(void) { return store_open(1) + open(1); }\nint guess(void) { return only_there(); }\n',
        "src/other.c": "int only_there(void) { return 1; }\nstatic int hidden_there(void) { return 1; }\n",
        "src/last.c": "int last(void) { return hidden_there(); }\n",
    };
    assert.deepEqual(await calls(files, "src/store.c#store_open"), ["check_mode"]);
    const { edges } = readGraphFromSqlite(join(roots.at(-1), "plexer")).graph;
    const from = (source) =>
        edges.filter((e) => e.relation === "calls" && e.source === source).map((e) => [e.target, e.confidence]);
    assert.deepEqual(from("src/main.c#run"), [["src/store.c#store_open", "extracted"]]);
    assert.deepEqual(from("src/main.c#guess"), [["src/other.c#only_there", "inferred"]]);
    assert.deepEqual(from("src/last.c#last"), []);
});

test("c++: a type that a header only declares is certain for code that includes its definition", async () => {
    const files = {
        "renderer.h":
            "#include <memory>\nclass Shader;\nclass Pen;\nnamespace gl { class Buffer; struct Page { Pen* pen; }; }\nclass Renderer {\npublic:\n  void draw();\n  void hold(Shader* other) { shader_ = other; }\n  Shader* get() { return shader_; }\n  Shader* shader_;\n  std::unique_ptr<gl::Buffer> buffer_;\n};\n",
        "shader.h":
            "class Shader { public: void bind(); };\nnamespace gl { class Buffer { public: void fill(); }; class Pen { public: void draw(); }; }\n",
        "pen.h": "class Pen { public: void draw(); };\n",
        "renderer.cpp":
            '#include "renderer.h"\n#include "shader.h"\nvoid Renderer::draw() { shader_->bind(); buffer_->fill(); }\nvoid twice(Renderer& one) { one.get()->bind(); }\nvoid either(gl::Page& page) { page.pen->draw(); }\n',
        "blind.cpp": '#include "renderer.h"\nvoid blind(Renderer& one) { one.get()->bind(); }\n',
    };
    const root = project(files);
    await buildGraph(root);
    const { edges } = readGraphFromSqlite(join(root, "plexer")).graph;
    const from = (source) =>
        edges
            .filter(
                (e) =>
                    /^(?:calls|references)$/.test(e.relation) && e.source === source && e.target.startsWith("shader.h"),
            )
            .map((e) => `${e.target.split("#")[1]} ${e.confidence}`)
            .sort();
    assert.deepEqual(from("renderer.cpp#Renderer.draw"), ["Buffer.fill extracted", "Shader.bind extracted"]);
    assert.deepEqual(from("renderer.cpp#twice"), ["Shader.bind extracted"]);
    assert.deepEqual(from("renderer.cpp#either"), ["Pen.draw inferred"]);
    assert.deepEqual(from("blind.cpp#blind"), ["Shader.bind inferred"]);
    assert.deepEqual(from("renderer.h#Renderer.hold"), ["Shader inferred"]);
});

test("a value whose type is only a type parameter can be called", async () => {
    const files = {
        "each.cpp":
            "void done();\nvoid done() {}\ntemplate <class F> void each(F visit) { visit([](auto item) { item.run(); }); done(); }\n",
        "Each.kt": "fun finish() {}\nfun <F> each(visit: F) { visit { it.run() }; visit(1); finish() }\n",
    };
    assert.deepEqual(await calls(files, "each.cpp#each"), ["done"]);
    assert.deepEqual(await calls(files, "Each.kt#each"), ["finish"]);
});

test("an extension method is a member of the class that it is written in, too", async () => {
    const files = {
        "Each.cs":
            "using System.Collections.Generic;\nstatic class Each {\n    public static T First<T>(this IEnumerable<T> all) { return Next(all); }\n    public static T Next<T>(this IEnumerable<T> all) { return default(T); }\n}\n",
    };
    assert.deepEqual(await calls(files, "Each.cs#Each.First"), ["Each.Next"]);
});

test("all parts of a class count that is written for each platform, also those without members", async () => {
    const files = {
        "src/commonMain/kotlin/Lost.kt":
            'package files\n\nexpect class Lost(message: String) : Exception\n\nfun find() { throw Lost("a") }\n',
        "src/jvmMain/kotlin/Lost.kt":
            "package files\n\nactual class Lost actual constructor(message: String) : Exception(message)\n",
        "src/jsMain/kotlin/Lost.kt":
            "package files\n\nactual class Lost actual constructor(message: String) : Exception(message) {\n    fun code() = 1\n}\n",
    };
    assert.deepEqual(await calls(files, "src/commonMain/kotlin/Lost.kt#find"), ["Lost", "Lost", "Lost"]);
});

test("swift: a call with other labels means the method of the base class from outside", async () => {
    const files = {
        "Sources/App/User.swift":
            "import Fluent\nclass User: Model {\n    func save() {}\n    static func find(name: String) -> User { User() }\n}\nclass Plain { func store() {} }\n",
        "Sources/App/Run.swift":
            'func run(user: User, plain: Plain) {\n    user.save(on: 1).store()\n    User.find(1, on: 2).save()\n}\nfunc both(user: User) {\n    user.save()\n    User.find(name: "x").save()\n}\n',
    };
    assert.deepEqual(await calls(files, "Sources/App/Run.swift#run"), []);
    assert.deepEqual(await calls(files, "Sources/App/Run.swift#both"), ["User.find", "User.save"]);
});

test("typescript: a type that contains itself has an end", async () => {
    const files = {
        "src/tree.ts":
            "class Leaf { size() { return 1; } }\ntype Tree = Leaf | Branch;\ntype Branch = Tree | Tree[];\nexport function run(tree: Tree, branch: Branch) { tree.size(); branch.missing(); }\n",
    };
    assert.deepEqual(await calls(files, "src/tree.ts#run"), ["Leaf.size"]);
});

test("kotlin: the default values of an `expect` function count for each `actual`", async () => {
    const write = (keyword, value) =>
        `package io\n${keyword} open class Files\ninternal ${keyword} constructor(${keyword === "actual" ? "actual " : ""}val root: String) {\n    ${keyword} fun write(path: String, isNew: Boolean${value}, run: () -> Unit)${keyword === "actual" ? " { run() }" : ""}\n}\n`;
    const files = {
        "src/commonMain/kotlin/Files.kt": write("expect", " = false"),
        "src/jvmMain/kotlin/Files.kt": write("actual", ""),
        "src/jvmTest/kotlin/FilesTest.kt": 'package io\nfun check(files: Files) { files.write("a") { } }\n',
    };
    assert.deepEqual(await calls(files, "src/jvmTest/kotlin/FilesTest.kt#check"), ["Files.write", "Files.write"]);
});

test("kotlin: an overload that one platform adds does not hide the function of the others", async () => {
    const files = {
        "src/commonMain/kotlin/Files.kt":
            'package io\nexpect class Files {\n    fun make(path: String, isNew: Boolean = false)\n}\nfun setUp(files: Files) { files.make("a") }\n',
        "src/jvmMain/kotlin/Files.kt":
            "package io\nactual class Files {\n    actual fun make(path: String, isNew: Boolean) {}\n    fun make(path: String) {}\n}\n",
        "src/jsMain/kotlin/Files.kt":
            "package io\nactual class Files {\n    actual fun make(path: String, isNew: Boolean) {}\n}\n",
    };
    await calls(files, "");
    const { edges } = readGraphFromSqlite(join(roots.at(-1), "plexer")).graph;
    const called = edges
        .filter((e) => e.relation === "calls" && e.source === "src/commonMain/kotlin/Files.kt#setUp")
        .map((e) => e.target.replace(/^src\/(.*?)Main.*#/, "$1 "))
        .sort();
    assert.deepEqual(called, ["common Files.make", "js Files.make", "jvm Files.make~2"]);
});

test("c#: a class with several outside parents gives what the one with a type argument contains", async () => {
    const files = {
        "src/Token.cs":
            "using System.Collections.Generic;\nnamespace App {\n    public class Token : System.ICloneable, IEnumerable<Token> {\n        public void Read() {}\n    }\n    public class Use {\n        void Run(Token token) { foreach (var one in token) one.Read(); }\n    }\n}\n",
    };
    assert.deepEqual(await calls(files, "src/Token.cs#Use.Run"), ["Token.Read"]);
});

test("a call on an interface stays inside its workspace package, and out of benchmarks and fixtures", async () => {
    const files = {
        "package.json": '{ "workspaces": ["packages/*"] }\n',
        "packages/a/package.json": '{ "name": "a" }\n',
        "packages/b/package.json": '{ "name": "b" }\n',
        "packages/a/src/runner.ts": "export interface Runner { run(): void }\n",
        "packages/a/src/fast.ts":
            'import { Runner } from "./runner";\nexport class Fast implements Runner { run() {} }\n',
        "packages/a/src/main.ts":
            'import { Runner } from "./runner";\nexport function main(runner: Runner) { runner.run(); }\n',
        "packages/a/bench/fake.ts":
            'import { Runner } from "../src/runner";\nexport class Fake implements Runner { run() {} }\n',
        "packages/b/src/other.ts":
            "interface Runner { run(): void }\nexport class Other implements Runner { run() {} }\n",
    };
    assert.deepEqual(await calls(files, "packages/a/src/main.ts#main"), ["Fast.run", "Runner.run"]);
});

test("a call on an unknown value means the only method with that name, and never a field", async () => {
    const main = "export function main(item) { item.calculateBalance(); }\n",
        ledger = "export class Ledger { calculateBalance() {} }\n";
    const account = "export function Account() {}\nAccount.prototype.calculateBalance = function () {};\n";
    const called = (source) => calls({ "lib.js": main + source }, "lib.js#main");
    assert.deepEqual(await called("export class Record { calculateBalance = 1 }\n"), []);
    assert.deepEqual(await called(ledger), ["Ledger.calculateBalance"]);
    assert.deepEqual(await called(account), ["Account.calculateBalance"]);
    assert.deepEqual(await called(ledger + account), []);
});

/** Each has a list with a comment, which must not count as one of its parts. */
const COMMENTED = {
    "a.py": [
        "def main():\n    x, y = (\n        A(),\n        # why\n        B(),\n    )\n    y.run()\nclass A: pass\nclass B:\n    def run(self): pass\n",
        "main",
    ],
    "a.rs": [
        "struct A; struct B;\nimpl B { fn run(&self) {} }\nfn pair() -> (A, /* why */ B) { (A, B) }\nfn main() { let (x, y) = pair(); y.run(); }\n",
        "main",
    ],
    "a.php": [
        "<?php\nclass A {}\nclass B { function run() {} }\nfunction main() {\n    [$x, $y] = [new A(), /* why */ new B()];\n    $y->run();\n}\n",
        "main",
    ],
    "a.cs": [
        "class A {}\nclass B { public void Run() {} }\nclass M {\n    (A, /* why */ B) Pair() { return (new A(), new B()); }\n    void Main() { var (x, y) = Pair(); y.Run(); }\n}\n",
        "M.Main",
    ],
    "a.kt": [
        "class A\nclass B { fun run() {} }\nfun each(f: (A, B) -> Unit) {}\nfun main() { each { a, /* why */ b -> b.run() } }\n",
        "main",
    ],
    "a.swift": [
        "class A {}\nclass B { func run() {} }\nfunc each(_ f: (A, B) -> Void) {}\nfunc main() { each { a, /* why */ b in b.run() } }\n",
        "main",
    ],
    "a.rb": [
        "class A; end\nclass B\n  def run; end\nend\ndef main\n  x, y = A.new,\n    # why\n    B.new\n  y.run\nend\n",
        "main",
    ],
};

test("what a class gets from its parent outside, a symbol in its body and the only extension with a member are guesses", async () => {
    const confidences = async (path, source) => {
        const root = project({ [path]: source });
        await buildGraph(root);
        return readGraphFromSqlite(join(root, "plexer"))
            .graph.edges.filter((e) => e.relation !== "contains")
            .map((e) => `${e.target.split("#")[1]} ${e.confidence}`)
            .sort();
    };
    assert.deepEqual(
        await confidences(
            "a.rb",
            "class Order < ActiveRecord::Base\n  def total = 1\nend\ndef run = Order.find(1).total\n",
        ),
        ["Order extracted", "Order.total inferred"],
    );
    assert.deepEqual(await confidences("a.rb", "class Order\n  before_save :tidy\n  def tidy = 1\nend\n"), [
        "Order.tidy inferred",
    ]);
    assert.deepEqual(
        await confidences(
            "a.rb",
            "class NoteMailer < ApplicationMailer\n  def welcome = 1\nend\ndef run = NoteMailer.welcome\n",
        ),
        ["NoteMailer extracted", "NoteMailer.welcome inferred"],
    );
    assert.deepEqual(
        await confidences(
            "a.swift",
            'extension View { func card() -> some View { self } }\nfunc run() { Text("a").bold().card() }\n',
        ),
        ["View.card inferred"],
    );
});

test("a comment in a list does not move what comes after it", async () => {
    for (const [path, [source, main]] of Object.entries(COMMENTED)) {
        const found = await calls({ [path]: source }, `${path}#${main}`);
        assert.ok(
            found.some((name) => /^B\.run$/i.test(name)),
            `${path}: ${found}`,
        );
    }
});

test("an update after an edit gives the links of a new index, also when several files define the type", async () => {
    const root = mkdtempSync(join(tmpdir(), "plexer-types-"));
    roots.push(root);
    writeFileSync(join(root, "Writer.Async.cs"), "public partial class Writer { public void Later() {} }\n");
    writeFileSync(join(root, "Writer.cs"), "public partial class Writer { public void Now() {} }\n");
    writeFileSync(join(root, "Text.cs"), "class Text : Writer { void Run() { Now(); Later(); } }\n");
    const links = async (options) => {
        await buildGraph(root, options);
        return readGraphFromSqlite(join(root, "plexer")).graph.edges.map(
            (e) => `${e.source} ${e.relation} ${e.target}`,
        );
    };
    await links();
    writeFileSync(
        join(root, "Writer.cs"),
        "public partial class Writer { public void Now() {} public void Other() {} }\n",
    );
    assert.deepEqual(await links(), await links({ reuse: false }));
});

test("go: an update after a change of a package clause links the files that import the package again", async () => {
    const root = project({
        "go.mod": "module example.com/shop\n\ngo 1.23\n",
        "go-store/store.go": "package goStore\n\nfunc Open() {}\n",
        "shop.go": 'package shop\n\nimport "example.com/shop/go-store"\n\nfunc Run() { store.Open() }\n',
    });
    const targets = () =>
        readGraphFromSqlite(join(root, "plexer"))
            .graph.edges.filter((e) => e.source === "shop.go#Run")
            .map((e) => e.target);
    await buildGraph(root);
    assert.deepEqual(targets(), []);
    writeFileSync(join(root, "go-store/store.go"), "package store\n\nfunc Open() {}\n");
    await buildGraph(root);
    assert.deepEqual(targets(), ["go-store/store.go#Open"]);
});

test("typescript: `import Store = require(…)` is an import", async () => {
    const files = {
        "store.ts": "class Store { save() {} }\nexport = Store;\n",
        "run.ts": 'import Store = require("./store");\nexport function run() { new Store().save(); }\n',
    };
    assert.deepEqual(await calls(files, "run.ts#run"), ["Store", "Store.save"]);
});

test("python: an import can continue on the next line", async () => {
    const files = {
        "app/__init__.py": "",
        "app/store.py": "def save(): pass\n",
        "run.py": "import app.\\\n    store\ndef run(): app.store.save()\n",
    };
    assert.deepEqual(await calls(files, "run.py#run"), ["save"]);
});

test("python: a file with `__all__` still imports the modules that are not in it", async () => {
    const root = project({
        "app/__init__.py": "",
        "app/store.py": "LIMIT = 1\n",
        "app/run.py": "from . import store\n__all__ = ['run']\ndef run(): return store.LIMIT\n",
    });
    await buildGraph(root);
    const imports = readGraphFromSqlite(join(root, "plexer")).graph.edges.filter(
        (e) => e.relation === "imports" && e.source === "app/run.py",
    );
    assert.ok(imports.some((e) => e.target === "app/store.py"));
});

test("a file in the middle of an edit keeps its definitions", async () => {
    const broken = {
        "a.rs": "use *;\nfn keep() { let y = |m| { f(y) } }\n",
        "b.rs": 'pub fn keep() {}\n#[test]\nfn t() { x.find(b"a", |m| { p.push(m!(p, vec![m(0, 5)]);\n',
        "a.ts": "function keep() {}\nif (!info) {\n return { remote: {},\n }\n }\n return {\n address: info.address,",
        "b.ts": "function keep() {}\nexport { foo as bar ; };\n * app.get('/', (c) => {\n * return c.text(`Your IP: ${info.remote}`)\n * })\n *",
        "c.ts": "function keep() {}\n secure: true,\n },\n debug: false)\n}\n",
        "a.py": "def keep(): pass\ndef client(app)\n    return ( app.()\n",
        "A.java":
            "class A { void keep() {}\n private static value go from(Value value) {\n switch (value.kind()) {\n case ONE:\n double = value.get();\n",
        "a.go": 'package a\nfunc keep() {}\nvar cases = []struct{ name string }{\n{\nname: "a",\n,\n{\nname: "b",\n',
    };
    const root = project(broken);
    await buildGraph(root);
    const { nodes } = readGraphFromSqlite(join(root, "plexer")).graph;
    for (const path of Object.keys(broken))
        assert.ok(
            nodes.some((node) => node.path === path && node.name === "keep"),
            path,
        );
});

test("rust: a type gets its traits itself, also in a module of its file", async () => {
    const root = project({
        "Cargo.toml": '[package]\nname = "top"\nversion = "0.1.0"\n',
        "src/lib.rs":
            "pub struct Top;\npub struct Bot;\npub trait Tr {}\nmod inner { use super::*; impl Tr for Top {} impl super::Tr for super::Bot {} }\n",
    });
    await buildGraph(root);
    const { edges } = readGraphFromSqlite(join(root, "plexer")).graph;
    assert.deepEqual(
        edges
            .filter((e) => e.relation === "implements")
            .map((e) => e.source)
            .sort(),
        ["src/lib.rs#Bot", "src/lib.rs#Top"],
    );
});

test("rust: a path with a leading `::` starts at a crate", async () => {
    const files = {
        "Cargo.toml": "[workspace]\nmembers = ['app', 'store']\n",
        "app/Cargo.toml": "[package]\nname = 'app'\n",
        "store/Cargo.toml": "[package]\nname = 'store'\n",
        "store/src/lib.rs": "pub fn save() {}\npub struct Page;\nimpl Page { pub fn go() {} }\n",
        "app/src/lib.rs": "use ::store::Page;\npub fn run() { Page::go(); ::store::save(); }\n",
    };
    assert.deepEqual(await calls(files, "app/src/lib.rs#run"), ["Page.go", "save"]);
});

test("terraform: `var`, `local` and `module` are linked to what they name, from the resource around them", async () => {
    const root = project({
        "main.tf":
            'module "net" { source = "./net" }\nresource "aws_vm" "web" {\n  region = var.region\n  size = local.size\n  net = module.net.id\n  init = file("${path.module}/init.sh")\n}\n',
        "vars.tf": 'variable "region" {}\nlocals {\n  size = 1\n}\n',
        "init.sh": "echo\n",
    });
    await buildGraph(root);
    const { edges } = readGraphFromSqlite(join(root, "plexer")).graph,
        web = edges.filter((e) => e.source.includes("aws_vm") && e.relation === "references");
    assert.deepEqual(web.map((e) => e.target).sort(), ["main.tf#net", "vars.tf#region", "vars.tf#size"]);
    assert.ok(edges.some((e) => e.source === "main.tf" && e.target === "init.sh"));
});

test("a call on an unknown value means the only definition of the repository with that name", async () => {
    const files = {
        "lib/node.rb":
            "class Node\n  attr_reader :file_name\n  def full_name = 'node'\n  def path(parent) = parent.full_name\nend\n",
        "lib/top.rb": "class Top\n  def full_name = 'top'\n  def tool_version = 1\nend\n",
        "lib/policy.rb": "def check(spec)\n  spec.tool_version\n  spec.file_name\n  spec.full_name\nend\n",
        "src/Request.php":
            "<?php\nclass Request implements \\Lib\\Message {\n    public function getHeader() {}\n    public function wasRetried() {}\n}\n",
        "src/send.php":
            "<?php\nfunction send(\\Lib\\Message $message, $handler) {\n    $message->getHeader();\n    $answer = $handler($message);\n    $answer->getHeader();\n    $answer->wasRetried();\n}\n",
    };
    assert.deepEqual(await calls(files, "lib/policy.rb#check"), ["Node.file_name", "Top.tool_version"]);
    assert.deepEqual(await calls(files, "lib/node.rb#Node.path"), []); // Both classes have a `full_name`.
    assert.deepEqual(await calls(files, "src/send.php#send"), ["Request.wasRetried"]); // Values of an outside type have a `getHeader` too.
});

test("what an unknown member of an outside type gives is at most a guess, and so is all that comes out of it", async () => {
    const files = {
        "user.ts":
            "export class Lead {\n  sign() {}\n}\nexport class User {\n  lead() { return new Lead(); }\n  clear() {}\n  save() {}\n}\n",
        "app.ts":
            'import type { Repository } from "lib";\nimport { User } from "./user";\nexport function guessed(repo: Repository<User>) {\n  repo.clear();\n  repo.load(1).lead().sign();\n}\nexport function known(all: User[]) {\n  all.find((user) => user.save()).lead().sign();\n}\n',
    };
    await calls(files, "app.ts#known");
    const { edges } = readGraphFromSqlite(join(roots.at(-1), "plexer")).graph;
    const from = (source) =>
        edges
            .filter((e) => e.relation === "calls" && e.source === source)
            .map((e) => `${e.target.split("#")[1]} ${e.confidence}`)
            .sort();
    assert.deepEqual(from("app.ts#guessed"), ["Lead.sign inferred", "User.lead inferred"]);
    assert.deepEqual(from("app.ts#known"), ["Lead.sign extracted", "User.lead extracted", "User.save extracted"]);
});

test("a function that adds a member to every type is only a guess for a type from outside", async () => {
    const files = {
        "Order.cs": "namespace Shop;\npublic class Order { public void Pay() {} }\n",
        "Functions.cs":
            "namespace Shop.Tools;\npublic static class Functions { public static T Send<T>(this T value) => value; }\n",
        "Main.cs":
            "using Lib;\nusing Shop.Tools;\nnamespace Shop;\npublic class Main\n{\n    void Own(Order order) { order.Send().Pay(); }\n    void Other(IMediator lib) { lib.Send(); }\n}\n",
        "Unseen.cs": "using Lib;\nnamespace Shop;\npublic class Unseen { void Other(IMediator lib) { lib.Send(); } }\n",
        "Order.kt":
            "package shop\nimport lib.Mediator\nclass Order\nfun <T> T.send() {}\nfun own(order: Order) { order.send() }\nfun other(lib: Mediator) { lib.send() }\n",
    };
    assert.deepEqual(await links(files, "Main.cs#Main.Own"), ["Functions.Send extracted", "Order.Pay extracted"]);
    assert.deepEqual(await links(files, "Main.cs#Main.Other"), ["Functions.Send inferred"]);
    assert.deepEqual(await links(files, "Unseen.cs#Unseen.Other"), []);
    assert.deepEqual(await links(files, "Order.kt#own"), ["T.send extracted"]);
    assert.deepEqual(await links(files, "Order.kt#other"), ["T.send inferred"]);
});

test("a value stays a guess through several unknown members, and what is known about a list stays certain", async () => {
    const files = {
        "Order.java": "package shop;\npublic class Order { public void pay() {} public void add(int x) {} }\n",
        "Orders.java":
            "package shop;\nimport lib.JpaRepository;\npublic interface Orders extends JpaRepository<Order, Long> {}\n",
        "Main.java":
            "package shop;\nimport java.util.*;\nimport lib.*;\nclass Main {\n  void chain(Flux<Order> all) { all.log().publish().subscribe(o -> o.pay()); }\n  void repository(Orders orders) { orders.findById(1).get().pay(); }\n  void body(Response<Order> one) { one.getBody().add(1); }\n  void known(Map<String, List<Order>> all) { all.get(1).get(0).pay(); all.merge(1, null, (a, b) -> { a.get(0).add(1); return b; }); }\n}\n",
    };
    assert.deepEqual(await links(files, "Main.java#Main.chain"), ["Order.pay inferred"]);
    assert.deepEqual(await links(files, "Main.java#Main.repository"), ["Order.pay inferred"]);
    assert.deepEqual(await links(files, "Main.java#Main.body"), ["Order.add inferred"]);
    assert.deepEqual(await links(files, "Main.java#Main.known"), ["Order.add extracted", "Order.pay extracted"]);
});
