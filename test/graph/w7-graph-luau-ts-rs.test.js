import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { inspectSyntaxErrorsSync } from "../../src/graph/ast-guard.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { normalizeLuauForParse } from "../../src/graph/luau/normalize.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

const tempDirs = [];

function makeRepo(prefix, files) {
    const root = mkdtempSync(join(tmpdir(), `plexer-w7-${prefix}-`));
    tempDirs.push(root);
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
    return root;
}

async function buildAndLoad(prefix, files) {
    const root = makeRepo(prefix, files);
    const built = await buildGraph(root, { silent: true });
    assert.deepEqual(built.errors, [], `unexpected build errors: ${JSON.stringify(built.errors)}`);
    const graph = loadGraphCached(built.contextDir);
    assert.ok(graph, "expected graph to load");
    return graph;
}

function hasEdge(graph, source, target, relation = null, confidence = null) {
    return graph.edges.some(
        (e) =>
            e.source === source &&
            e.target === target &&
            (relation === null || e.relation === relation) &&
            (confidence === null || e.confidence === confidence),
    );
}

afterEach(() => {
    closeSqliteStores();
    while (tempDirs.length) {
        rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

describe("Wave 7 Track 4 — Luau File Recall Recovery (L1..L9)", () => {
    test("L1: follows transitive Luau barrel member re-exports with extracted confidence and cycle safety", async () => {
        const graph = await buildAndLoad("luau-l1-barrel", {
            "src/Leaf.luau": [
                "local Leaf = {}",
                "function Leaf.compute(x: number): number return x + 1 end",
                "return Leaf",
                "",
            ].join("\n"),
            "src/Mid.luau": ["local Leaf = require(script.Parent.Leaf)", "return { compute = Leaf.compute }", ""].join(
                "\n",
            ),
            "src/init.luau": ["local Mid = require(script.Mid)", "return { compute = Mid.compute }", ""].join("\n"),
            "src/Caller.luau": [
                "local Lib = require(script.Parent)",
                "local function run() return Lib.compute(41) end",
                "return { run = run }",
                "",
            ].join("\n"),
        });

        assert.ok(
            hasEdge(graph, "src/Caller.luau#run", "src/init.luau#compute", "calls", "extracted"),
            "caller should call init barrel alias as extracted",
        );
        assert.ok(
            hasEdge(graph, "src/Caller.luau#run", "src/Leaf.luau#compute", "calls", "extracted"),
            "caller should transitively resolve 2-hop Leaf implementation as extracted (not interface_dispatch)",
        );

        // Cycle safety: A aliases B aliases A must terminate cleanly.
        const cyclic = await buildAndLoad("luau-l1-cycle", {
            "src/A.luau": ["local B = require(script.Parent.B)", "return { ping = B.ping }", ""].join("\n"),
            "src/B.luau": ["local A = require(script.Parent.A)", "return { ping = A.ping }", ""].join("\n"),
            "src/Main.luau": [
                "local A = require(script.Parent.A)",
                "local function run() return A.ping() end",
                "return { run = run }",
                "",
            ].join("\n"),
        });
        assert.ok(hasEdge(cyclic, "src/Main.luau#run", "src/A.luau#ping", "calls"));
    });

    test("L2 & L3: typeof(setmetatable({} :: { ... }, Widget)) with same-name export type and self-referential __index", async () => {
        const graph = await buildAndLoad("luau-l2-l3-typeof", {
            "src/Child.luau": [
                "local Child = {}",
                "Child.__index = Child",
                "export type Child = typeof(setmetatable({} :: { tag: string }, Child))",
                "function Child.new(tag: string): Child",
                "    return setmetatable({ tag = tag }, Child)",
                "end",
                "function Child:ping(): string",
                "    return self.tag",
                "end",
                "return Child",
                "",
            ].join("\n"),
            "src/Widget.luau": [
                "local Child = require(script.Parent.Child)",
                "local Widget = {}",
                "Widget.__index = Widget",
                "export type Widget = typeof(setmetatable({} :: {",
                "    count: number,",
                "    child: Child.Child,",
                "}, Widget))",
                "function Widget.new(c: Child.Child): Widget",
                "    return setmetatable({ count = 0, child = c }, Widget)",
                "end",
                "function Widget:render(): string",
                "    return self.child:ping()",
                "end",
                "return Widget",
                "",
            ].join("\n"),
            "src/Use.luau": [
                "local Widget = require(script.Parent.Widget)",
                "local function drive(w: Widget.Widget): string",
                "    local a = w:render()",
                "    local b = w.child:ping()",
                "    return a .. b",
                "end",
                "return { drive = drive }",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/Widget.luau#render", "src/Child.luau#ping", "calls"));
        assert.ok(hasEdge(graph, "src/Use.luau#drive", "src/Widget.luau#render", "calls"));
        assert.ok(hasEdge(graph, "src/Use.luau#drive", "src/Child.luau#ping", "calls"));
    });

    test("L4: typed module table initializer attaches concrete member functions over structural type", async () => {
        const graph = await buildAndLoad("luau-l4-typed-table", {
            "src/Api.luau": [
                "type ApiType = { ping: () -> number, pong: () -> number }",
                "local Api: ApiType = {} :: any",
                "function Api.ping(): number return 1 end",
                "function Api.pong(): number return 2 end",
                "return Api",
                "",
            ].join("\n"),
            "src/Client.luau": [
                "local Api = require(script.Parent.Api)",
                "local function run() return Api.ping() + Api.pong() end",
                "return { run = run }",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/Client.luau#run", "src/Api.luau#ping", "calls"));
        assert.ok(hasEdge(graph, "src/Client.luau#run", "src/Api.luau#pong", "calls"));
    });

    test("L5: multiple nested M.Sub.* functions do not clobber each other or cycle", async () => {
        const graph = await buildAndLoad("luau-l5-nested-sub", {
            "src/Lib.luau": [
                "local M = {}",
                "M.Sub = {}",
                "function M.Sub.foo(): number return 1 end",
                "function M.Sub.bar(): number return 2 end",
                "function M.Sub.baz(): number return M.Sub.foo() + M.Sub.bar() end",
                "return M",
                "",
            ].join("\n"),
            "src/Use.luau": [
                "local Lib = require(script.Parent.Lib)",
                "local function run()",
                "    return Lib.Sub.foo() + Lib.Sub.bar() + Lib.Sub.baz()",
                "end",
                "return { run = run }",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/Use.luau#run", "src/Lib.luau#Sub.foo", "calls"));
        assert.ok(hasEdge(graph, "src/Use.luau#run", "src/Lib.luau#Sub.bar", "calls"));
        assert.ok(hasEdge(graph, "src/Use.luau#run", "src/Lib.luau#Sub.baz", "calls"));
        assert.ok(hasEdge(graph, "src/Lib.luau#Sub.baz", "src/Lib.luau#Sub.foo", "calls"));
        assert.ok(hasEdge(graph, "src/Lib.luau#Sub.baz", "src/Lib.luau#Sub.bar", "calls"));
    });

    test("L6: statement-level setmetatable(self, Box) preserves existing table fields and attaches metatable methods", async () => {
        const graph = await buildAndLoad("luau-l6-stmt-smt", {
            "src/Inner.luau": [
                "local Inner = {}",
                "Inner.__index = Inner",
                "function Inner.new() return setmetatable({}, Inner) end",
                "function Inner:read() return 7 end",
                "return Inner",
                "",
            ].join("\n"),
            "src/Box.luau": [
                "local Inner = require(script.Parent.Inner)",
                "local Box = {}",
                "Box.__index = Box",
                "function Box.new()",
                "    local self = { inner = Inner.new() }",
                "    setmetatable(self, Box)",
                "    return self",
                "end",
                "function Box:getValue() return self.inner:read() end",
                "return Box",
                "",
            ].join("\n"),
            "src/Use.luau": [
                "local Box = require(script.Parent.Box)",
                "local function run()",
                "    local b = Box.new()",
                "    return b:getValue() + b.inner:read()",
                "end",
                "return { run = run }",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/Use.luau#run", "src/Box.luau#new", "calls"));
        assert.ok(hasEdge(graph, "src/Use.luau#run", "src/Box.luau#getValue", "calls"));
        assert.ok(hasEdge(graph, "src/Use.luau#run", "src/Inner.luau#read", "calls"));
    });

    test("L7: chunk-param barrel contributor merges exported functions onto barrel root and links direct require(spec)(Root)", async () => {
        const graph = await buildAndLoad("luau-l7-chunk-barrel", {
            "src/init.luau": ["local Root = {}", "require(script.Sub)(Root)", "return Root", ""].join("\n"),
            "src/Sub.luau": [
                "return function(Root)",
                "    function Root.helper(x: number): number",
                "        return x + 1",
                "    end",
                "end",
                "",
            ].join("\n"),
            "src/Caller.luau": [
                "local Root = require(script.Parent)",
                "local function run() return Root.helper(5) end",
                "return { run = run }",
                "",
            ].join("\n"),
        });

        assert.ok(
            hasEdge(graph, "src/init.luau", "src/Sub.luau#Sub", "calls"),
            "direct require(script.Sub)(Root) must emit a call edge",
        );
        assert.ok(
            hasEdge(graph, "src/Caller.luau#run", "src/Sub.luau#helper", "calls"),
            "caller accessing Root.helper() must resolve barrel contributor function",
        );
    });

    test("L8 & L9: typed-any parenthesized require and structural interface colon dispatch with dot-fn guard", async () => {
        const graph = await buildAndLoad("luau-l8-l9", {
            "src/Foo.luau": ["local Foo = {}", "function Foo.bar(): number return 1 end", "return Foo", ""].join("\n"),
            "src/Types.luau": [
                "export type GraphObj = {",
                "    destroyNode: (self: GraphObj) -> (),",
                "    parseChunk: (self: GraphObj) -> (),",
                "}",
                "return nil",
                "",
            ].join("\n"),
            "src/State.luau": [
                "local State = {}",
                "State.__index = State",
                "function State:destroyNode() end",
                "return State",
                "",
            ].join("\n"),
            "src/Parser.luau": ["local Parser = {}", "function Parser.parseChunk() end", "return Parser", ""].join(
                "\n",
            ),
            "src/Main.luau": [
                "local Foo: any = (require)(script.Parent.Foo)",
                "local Types = require(script.Parent.Types)",
                "local function run(obj: Types.GraphObj)",
                "    obj:destroyNode()",
                "    obj:parseChunk()",
                "    return Foo.bar()",
                "end",
                "return { run = run }",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/Main.luau#run", "src/Foo.luau#bar", "calls"), "L8: (require) with : any");
        assert.ok(
            hasEdge(graph, "src/Main.luau#run", "src/State.luau#destroyNode", "calls"),
            "L9: structural interface colon method resolves to colon method definition",
        );
        assert.ok(
            !hasEdge(graph, "src/Main.luau#run", "src/Parser.luau#parseChunk"),
            "L9 guard: colon call on structural interface must not hijack unrelated module dot-function",
        );
    });
});

describe("Wave 7 Track 4 — Non-Luau TS/Rust Extraction, OPT-5 Scoped Reset, and Syntax Guard", () => {
    test("TS-G1 & TS-G2: ES2022 #private methods/fields/brand-checks and declare module interface augmentations", async () => {
        const graph = await buildAndLoad("ts-g1-g2", {
            "src/store.ts": "export class Store { save() { return 1; } }\n",
            "src/context.ts": [
                "import { Store } from './store';",
                "export interface ContextVariableMap {}",
                "export class Context {",
                "    #store = new Store();",
                "    #format(v: number) { return v + this.#store.save(); }",
                "    handle(x: unknown, vars: ContextVariableMap) {",
                "        const ok = x instanceof Context && #store in x;",
                "        return ok ? this.#format(1) : vars;",
                "    }",
                "}",
                "",
            ].join("\n"),
            "src/middleware/auth.ts": [
                "declare module '../context' {",
                "    interface ContextVariableMap { userId: string }",
                "}",
                "export const auth = true;",
                "",
            ].join("\n"),
            "src/context.test.ts": [
                "declare module './context' {",
                "    interface ContextVariableMap { testOnly: boolean }",
                "}",
                "export const t = 1;",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/context.ts#Context.handle", "src/context.ts#Context.#format", "calls"));
        assert.ok(hasEdge(graph, "src/context.ts#Context.#format", "src/store.ts#Store.save", "calls"));
        assert.ok(
            hasEdge(graph, "src/context.ts#Context.handle", "src/middleware/auth.ts#ContextVariableMap", "references"),
            "TS-G2: production declare module augmentation merges into target interface parts",
        );
        assert.ok(
            !hasEdge(graph, "src/context.ts#Context.handle", "src/context.test.ts#ContextVariableMap"),
            "TS-G2 guard: test-file module augmentation must not pollute production interface references",
        );
    });

    test("RS-G1, RS-G2, RS-G3 & Module Values: RefCell name preservation, outside trait impls, tuple destructuring, BTreeMap entry, and Type::CONST", async () => {
        const graph = await buildAndLoad("rs-g1-g2-g3", {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/counter.rs": [
                "pub struct Counter<W>(pub W);",
                "impl<W> Counter<W> {",
                "    pub const MAGIC: usize = 42;",
                "    pub fn get_mut(&mut self) -> &mut W { &mut self.0 }",
                "}",
                "",
            ].join("\n"),
            "src/sink.rs": [
                "use std::io;",
                "pub trait SinkError {",
                "    fn error_message<T: std::fmt::Display>(msg: T) -> Self;",
                "}",
                "impl SinkError for io::Error {",
                "    fn error_message<T: std::fmt::Display>(msg: T) -> io::Error {",
                "        io::Error::new(io::ErrorKind::Other, msg.to_string())",
                "    }",
                "}",
                "impl SinkError for Box<dyn std::error::Error> {",
                "    fn error_message<T: std::fmt::Display>(msg: T) -> Box<dyn std::error::Error> {",
                "        Box::<dyn std::error::Error>::from(msg.to_string())",
                "    }",
                "}",
                "",
            ].join("\n"),
            "src/category.rs": [
                "#[derive(Ord, PartialOrd, Eq, PartialEq)]",
                "pub enum Category { Input, Output }",
                "impl Category {",
                '    pub fn as_str(&self) -> &str { "cat" }',
                "}",
                "pub struct Flag;",
                "impl Flag {",
                "    pub fn doc_category(&self) -> Category { Category::Input }",
                "}",
                "pub enum Match { None, Hit }",
                "impl Match {",
                "    pub fn or(self, other: Self) -> Self { other }",
                "}",
                "",
            ].join("\n"),
            "src/lib.rs": [
                "pub mod counter;",
                "pub mod sink;",
                "pub mod category;",
                "use std::cell::RefCell;",
                "use std::collections::BTreeMap;",
                "use std::io;",
                "use crate::counter::Counter;",
                "use crate::sink::SinkError;",
                "use crate::category::{Category, Flag, Match};",
                "pub struct Summary<W> { wtr: RefCell<Counter<W>> }",
                "impl<W> Summary<W> {",
                "    pub fn get_mut(&mut self) -> &mut W { self.wtr.get_mut().get_mut() }",
                "}",
                "pub fn report(res: Result<(), String>, flags: &[Flag]) -> Result<usize, io::Error> {",
                "    let (mut a, (mut b, _)) = (Match::None, (Match::None, 0));",
                "    let _ = a.or(b);",
                "    let mut cats = BTreeMap::new();",
                "    for flag in flags {",
                "        let _ = cats.entry(flag.doc_category()).or_insert(String::new());",
                "    }",
                "    for (cat, _v) in cats.iter() { let _ = cat.as_str(); }",
                "    res.map_err(io::Error::error_message)?;",
                '    let _ = io::Error::error_message("boom");',
                "    Ok(Counter::<()>::MAGIC)",
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/lib.rs#Summary.get_mut", "src/counter.rs#Counter.get_mut", "calls"));
        assert.ok(
            hasEdge(graph, "src/lib.rs#report", "src/sink.rs#io::Error.error_message", "references") ||
                graph.edges.some(
                    (e) =>
                        e.source === "src/lib.rs#report" &&
                        e.target.startsWith("src/sink.rs#") &&
                        e.target.endsWith("error_message"),
                ),
        );
        // Must NOT false-positive onto Box<dyn std::error::Error> impl (line 11).
        const sinkErrNodes = graph.nodes.filter((n) => n.path === "src/sink.rs" && n.name === "error_message");
        const boxImpl = sinkErrNodes.find((n) => n.span.startsWith("L11-"));
        assert.ok(boxImpl, "expected Box<dyn Error> error_message node");
        assert.ok(
            !graph.edges.some((e) => e.source === "src/lib.rs#report" && e.target === boxImpl.id),
            "RS-G2: io::Error::error_message must not link to Box<dyn std::error::Error> impl",
        );
        assert.ok(hasEdge(graph, "src/lib.rs#report", "src/category.rs#Match.or", "calls"));
        assert.ok(hasEdge(graph, "src/lib.rs#report", "src/category.rs#Category.as_str", "calls"));
        assert.ok(hasEdge(graph, "src/lib.rs#report", "src/counter.rs#Counter.MAGIC", "references"));
    });

    test("RS-G3 guard: repo struct with .entry() method is NOT overwritten to Map and keeps resolving subsequent methods", async () => {
        const graph = await buildAndLoad("rs-g3-entry-guard", {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/cache.rs": [
                "pub struct MyCache;",
                "impl MyCache {",
                "    pub fn new() -> Self { MyCache }",
                "    pub fn entry(&mut self, _k: &str) {}",
                "    pub fn flush(&mut self) {}",
                "}",
                "",
            ].join("\n"),
            "src/lib.rs": [
                "pub mod cache;",
                "use crate::cache::MyCache;",
                "pub fn run() {",
                "    let mut c = MyCache::new();",
                '    c.entry("a");',
                "    c.flush();",
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(
            hasEdge(graph, "src/lib.rs#run", "src/cache.rs#MyCache.entry", "calls"),
            "MyCache::entry call must link to repo struct method",
        );
        assert.ok(
            hasEdge(graph, "src/lib.rs#run", "src/cache.rs#MyCache.flush", "calls"),
            "MyCache::flush call after .entry() must still resolve to repo struct method",
        );
    });

    test("OPT-5: scoped file.values reset invalidates transitive callers (ESM + CJS require) so inferred return types stay fresh", async () => {
        const graph = await buildAndLoad("opt5-transitive-reset", {
            "src/models.js": [
                "export class Cursor {",
                "    readRow() { return 1; }",
                "}",
                "export class TxConn {",
                "    beginTx() { return true; }",
                "    openCursor() { return new Cursor(); }",
                "}",
                "",
            ].join("\n"),
            "src/leaf.js": [
                "import { TxConn } from './models.js';",
                "export function keep() { return TxConn; }",
                "export function makeCursor(conn) {",
                "    conn.beginTx();",
                "    return conn.openCursor();",
                "}",
                "",
            ].join("\n"),
            "src/mid.js": [
                "import { makeCursor } from './leaf.js';",
                "export function wrapCursor(conn) {",
                "    return makeCursor(conn);",
                "}",
                "",
            ].join("\n"),
            "src/top.js": [
                "import { wrapCursor } from './mid.js';",
                "export function run(conn) {",
                "    return wrapCursor(conn).readRow();",
                "}",
                "",
            ].join("\n"),
            "src/cjs_top.js": [
                "function runCjs(conn) {",
                "    const mid = require('./mid.js');",
                "    return mid.wrapCursor(conn).readRow();",
                "}",
                "module.exports = { runCjs };",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/leaf.js#makeCursor", "src/models.js#TxConn.beginTx", "calls"));
        assert.ok(hasEdge(graph, "src/leaf.js#makeCursor", "src/models.js#TxConn.openCursor", "calls"));
        assert.ok(
            hasEdge(graph, "src/top.js#run", "src/models.js#Cursor.readRow", "calls"),
            "3-hop ESM transitive caller must see freshly inferred Cursor return type",
        );
        assert.ok(
            hasEdge(graph, "src/cjs_top.js#runCjs", "src/models.js#Cursor.readRow", "calls"),
            "CJS require() caller must also be invalidated via module terms",
        );
    });

    test("ast-guard & Luau typeof normalization: zero FPs on Rust #[cfg] match arms, TS generics, and multiline Luau typeof while still catching real syntax errors", async () => {
        await warmGrammars(["a.rs", "a.ts", "a.luau"]);

        const rsValid = [
            "fn pick(mode: &str) -> i32 {",
            "    match mode {",
            '        #[cfg(feature = "pcre2")]',
            '        "pcre2" => 1,',
            '        #[cfg(not(feature = "pcre2"))]',
            '        "pcre2" => 2,',
            "        _ => 0,",
            "    }",
            "}",
        ].join("\n");
        assert.equal(inspectSyntaxErrorsSync("args.rs", rsValid).errorCount, 0);
        assert.ok(inspectSyntaxErrorsSync("args.rs", "fn broken( { ").errorCount > 0);

        const tsValid = [
            "type Simplify<T> = { [K in keyof T]: T[K] } & {};",
            "export type Endpoint<I, O> = Simplify<{ output: unknown extends O ? {} : O; input: I }>;",
        ].join("\n");
        assert.equal(inspectSyntaxErrorsSync("types.ts", tsValid).errorCount, 0);
        assert.ok(inspectSyntaxErrorsSync("types.ts", "export type Bad = { a: ( }").errorCount > 0);

        const luauValid = [
            "local Widget = {}",
            "Widget.__index = Widget",
            "export type Widget = typeof(setmetatable({} :: {",
            "    count: number,",
            "    label: string,",
            "}, Widget))",
            "return Widget",
        ].join("\n");
        const norm = normalizeLuauForParse(luauValid);
        assert.equal(
            norm.split("\n").length,
            luauValid.split("\n").length,
            "typeof replacement must preserve exact line count",
        );
        assert.ok(norm.includes("__plx_typeof_0"), "typeof must normalize to __plx_typeof_0");
        assert.equal(inspectSyntaxErrorsSync("Widget.luau", luauValid).errorCount, 0);
        assert.ok(inspectSyntaxErrorsSync("Widget.luau", "local function bad(\n").errorCount > 0);
    });
});
