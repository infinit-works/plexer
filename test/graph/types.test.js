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

async function calls(files, source) {
    const root = mkdtempSync(join(tmpdir(), "plexer-types-"));
    roots.push(root);
    for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
    }
    await buildGraph(root);
    return readGraphFromSqlite(join(root, "plexer")).graph.edges.filter((e) => e.relation === "calls" && e.source === source).map((e) => e.target.split("#")[1]).sort();
}

test("a new variable can use the one with the same name before it", async () => {
    const files = {
        "a.py": "class Draft:\n    def trim(self) -> 'Page': ...\nclass Page:\n    def save(self): ...\ndef run(x: Draft):\n    x = x.trim()\n    x.save()\n",
        "b.go": "package b\n\ntype Draft struct{}\n\nfunc (d *Draft) Trim() *Page { return nil }\n\ntype Page struct{}\n\nfunc (p *Page) Save() {}\n\nfunc Run(x *Draft) {\n\tif true {\n\t\tx := x.Trim()\n\t\tx.Save()\n\t}\n}\n",
        "src/lib.rs": "pub struct Draft;\nimpl Draft { fn trim(self) -> Page { Page } }\npub struct Page;\nimpl Page { fn save(self) {} }\npub fn run(x: Draft) { let x = x.trim(); x.save(); }\n",
    };
    assert.deepEqual(await calls(files, "a.py#run"), ["Draft.trim", "Page.save"]);
    assert.deepEqual(await calls(files, "b.go#Run"), ["Draft.Trim", "Page.Save"]);
    assert.deepEqual(await calls(files, "src/lib.rs#run"), ["Draft.trim", "Page.save"]);
});

test("rust: code in the arguments of a macro is linked", async () => {
    const files = {
        "src/lib.rs": "#[macro_use]\nmod log;\npub struct Page;\nimpl Page { pub fn size(&self) -> usize { 1 } }\npub fn check(page: &Page) { assert_eq!(page.size(), vec![one()][0]); note!(one()); }\npub fn one() -> usize { 1 }\nmod tests {\n    thread_local!(static A: u8 = 1);\n    pub fn inner() { println!(\"{}\", super::one()); }\n}\n",
        "src/log.rs": "macro_rules! note { ($e:expr) => { println!(\"{}\", $e) }; }\npub fn note() {}\n",
    };
    assert.deepEqual(await calls(files, "src/lib.rs#check"), ["Page.size", "note", "one"]);
    assert.deepEqual(await calls(files, "src/lib.rs#inner"), ["one"]);
});

test("rust: super and crate follow the mod declarations", async () => {
    const files = {
        "Cargo.toml": "[package]\nname = \"app\"\nversion = \"0.1.0\"\n",
        "src/lib.rs": "pub mod shapes;\npub fn helper() {}\n",
        "src/shapes/mod.rs": "mod circle;\npub use circle::Circle;\npub fn area() {}\n",
        "src/shapes/circle.rs": "pub struct Circle;\nimpl Circle { pub fn draw(&self) { super::area(); super::super::helper(); crate::helper(); } }\n",
        "tests/main.rs": "mod util;\nfn run() { util::setup().draw(); }\n",
        "tests/util.rs": "pub fn setup() -> app::shapes::Circle { crate::done(); app::shapes::Circle }\npub fn helper() {}\n",
    };
    assert.deepEqual(await calls(files, "src/shapes/circle.rs#Circle.draw"), ["area", "helper"]);
    assert.deepEqual(await calls(files, "tests/main.rs#run"), ["Circle.draw", "setup"]);
});

test("rust: a trait gives its methods to a type of another file", async () => {
    const files = {
        "src/lib.rs": "mod shape;\nmod circle;\nmod draw;\n",
        "src/shape.rs": "pub trait Shape { fn area(&self) -> f64; fn twice(&self) -> f64 { self.area() * 2.0 } }\n",
        "src/circle.rs": "pub struct Circle;\n",
        "src/draw.rs": "use crate::{circle::Circle, shape::Shape};\nimpl Shape for Circle { fn area(&self) -> f64 { 1.0 } }\nfn run(c: Circle, all: Vec<Box<dyn Shape>>) { c.twice(); for one in all.iter() { one.area(); } }\n",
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
        "pkg/DESCRIPTION": "Package: tidyshop\nVersion: 1.0\n", "pkg/R/price.R": "price <- function(x) x\nfilter <- function(x) x\n",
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
        "src/store.c": "#include \"../include/store.h\"\nstatic int check_mode(int mode) { return mode; }\nint store_open(int mode) { return check_mode(mode); }\nint store_close(void) { return 0; }\nint open(int mode) { return mode; }\n",
        "test/store.c": "int store_open(int mode) { return 0; }\nint check_mode(int mode) { return 0; }\n",
        "src/main.c": "#include \"../include/store.h\"\n#include <fcntl.h>\nint run(void) { return store_open(1) + open(1); }\nint guess(void) { return only_there(); }\n",
        "src/other.c": "int only_there(void) { return 1; }\nstatic int hidden_there(void) { return 1; }\n",
        "src/last.c": "int last(void) { return hidden_there(); }\n",
    };
    assert.deepEqual(await calls(files, "src/store.c#store_open"), ["check_mode"]);
    const { edges } = readGraphFromSqlite(join(roots.at(-1), "plexer")).graph;
    const from = (source) => edges.filter((e) => e.relation === "calls" && e.source === source).map((e) => [e.target, e.confidence]);
    assert.deepEqual(from("src/main.c#run"), [["src/store.c#store_open", "extracted"]]);
    assert.deepEqual(from("src/main.c#guess"), [["src/other.c#only_there", "inferred"]]);
    assert.deepEqual(from("src/last.c#last"), []);
});

test("a value whose type is only a type parameter can be called", async () => {
    const files = {
        "each.cpp": "void done();\nvoid done() {}\ntemplate <class F> void each(F visit) { visit([](auto item) { item.run(); }); done(); }\n",
        "Each.kt": "fun finish() {}\nfun <F> each(visit: F) { visit { it.run() }; visit(1); finish() }\n",
    };
    assert.deepEqual(await calls(files, "each.cpp#each"), ["done"]);
    assert.deepEqual(await calls(files, "Each.kt#each"), ["finish"]);
});

test("an extension method is a member of the class that it is written in, too", async () => {
    const files = { "Each.cs": "using System.Collections.Generic;\nstatic class Each {\n    public static T First<T>(this IEnumerable<T> all) { return Next(all); }\n    public static T Next<T>(this IEnumerable<T> all) { return default(T); }\n}\n" };
    assert.deepEqual(await calls(files, "Each.cs#Each.First"), ["Each.Next"]);
});

test("all parts of a class count that is written for each platform, also those without members", async () => {
    const files = {
        "src/commonMain/kotlin/Lost.kt": "package files\n\nexpect class Lost(message: String) : Exception\n\nfun find() { throw Lost(\"a\") }\n",
        "src/jvmMain/kotlin/Lost.kt": "package files\n\nactual class Lost actual constructor(message: String) : Exception(message)\n",
        "src/jsMain/kotlin/Lost.kt": "package files\n\nactual class Lost actual constructor(message: String) : Exception(message) {\n    fun code() = 1\n}\n",
    };
    assert.deepEqual(await calls(files, "src/commonMain/kotlin/Lost.kt#find"), ["Lost", "Lost", "Lost"]);
});
