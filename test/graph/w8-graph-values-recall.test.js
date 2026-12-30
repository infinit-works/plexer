import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

const tempDirs = [];

function makeRepo(prefix, files) {
    const root = mkdtempSync(join(tmpdir(), `plexer-w8-${prefix}-`));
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
    while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe("Wave 8 Track 8B — Module-Level Value Holder Preservation & Member Clear Guard", () => {
    test("TS ESM + CJS + namespace exported instances/factories preserve valueNode without mis-attributing .member calls", async () => {
        const graph = await buildAndLoad("values-ts-cjs", {
            "src/reg.ts": [
                "export class Registry { foo() { return 1; } }",
                "export function createApp() { return new Registry(); }",
                "export const defaultRegistry = new Registry();",
                "export const app = createApp();",
                "export const cfg = { a: 1 };",
                "export namespace NS {",
                "    export const inst = new Registry();",
                "    export const CONST = 7;",
                "}",
                "const defObj = { reg: defaultRegistry };",
                "export default defObj;",
                "",
            ].join("\n"),
            "src/barrel.ts": 'export * from "./reg";\n',
            "src/cjs.js": [
                "class Box { open() { return 1; } }",
                "function makeBox() { return new Box(); }",
                "const localBox = new Box();",
                "const localMade = makeBox();",
                "exports.box = localBox;",
                "exports.made = localMade;",
                "exports.LIMIT = 9;",
                "",
            ].join("\n"),
            "src/use.ts": [
                'import defObj, { defaultRegistry, app, cfg, NS } from "./reg";',
                'import * as ns from "./reg";',
                'import { defaultRegistry as reReg, app as reApp } from "./barrel";',
                "export function uDirect() { defaultRegistry.foo(); app.foo(); return cfg.a; }",
                "export function uNs() { ns.defaultRegistry.foo(); ns.app.foo(); return ns.cfg.a; }",
                "export function uReexport() { reReg.foo(); reApp.foo(); }",
                "export function uInnerNs() { NS.inst.foo(); return NS.CONST; }",
                "export function uDefault() { defObj.reg.foo(); }",
                "export class Svc {",
                "    reg = defaultRegistry;",
                "    run() { this.reg.foo(); }",
                "}",
                "",
            ].join("\n"),
            "src/use-cjs.js": [
                'const cjs = require("./cjs");',
                'const { box, made, LIMIT } = require("./cjs");',
                "function c1() { cjs.box.open(); }",
                "function c2() { cjs.made.open(); }",
                "function c3() { return cjs.LIMIT; }",
                "function c4() { box.open(); }",
                "function c5() { made.open(); }",
                "function c6() { return LIMIT; }",
                "",
            ].join("\n"),
        });

        // ESM direct, namespace, barrel re-export, inner namespace, default export
        assert.ok(hasEdge(graph, "src/use.ts#uDirect", "src/reg.ts#defaultRegistry", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#uDirect", "src/reg.ts#app", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#uDirect", "src/reg.ts#cfg", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#uDirect", "src/reg.ts#Registry.foo", "calls", "extracted"));
        assert.ok(
            !hasEdge(graph, "src/use.ts#uDirect", "src/reg.ts#defaultRegistry", "calls"),
            "member call .foo() must NEVER be mis-attributed as calls -> defaultRegistry",
        );
        assert.ok(
            !hasEdge(graph, "src/use.ts#uDirect", "src/reg.ts#app", "calls"),
            "member call .foo() must NEVER be mis-attributed as calls -> app",
        );

        assert.ok(hasEdge(graph, "src/use.ts#uNs", "src/reg.ts#defaultRegistry", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#uNs", "src/reg.ts#app", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#uNs", "src/reg.ts#cfg", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#uNs", "src/reg.ts#Registry.foo", "calls", "extracted"));

        assert.ok(hasEdge(graph, "src/use.ts#uReexport", "src/reg.ts#defaultRegistry", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#uReexport", "src/reg.ts#app", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#uReexport", "src/reg.ts#Registry.foo", "calls", "extracted"));

        assert.ok(hasEdge(graph, "src/use.ts#uInnerNs", "src/reg.ts#NS.inst", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#uInnerNs", "src/reg.ts#NS.CONST", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#uInnerNs", "src/reg.ts#Registry.foo", "calls", "extracted"));

        assert.ok(hasEdge(graph, "src/use.ts#uDefault", "src/reg.ts#defObj", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#uDefault", "src/reg.ts#Registry.foo", "calls", "extracted"));

        // Instance field holding exported value must not leak valueNode onto method reading this.reg
        assert.ok(hasEdge(graph, "src/use.ts#Svc.run", "src/reg.ts#Registry.foo", "calls", "extracted"));
        assert.ok(
            !hasEdge(graph, "src/use.ts#Svc.run", "src/reg.ts#defaultRegistry"),
            "this.reg.foo() must not emit false-positive reference to defaultRegistry",
        );

        // CJS local-alias exports (`const localBox = new Box(); exports.box = localBox`)
        assert.ok(hasEdge(graph, "src/use-cjs.js#c1", "src/cjs.js#box", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use-cjs.js#c1", "src/cjs.js#Box.open", "calls", "extracted"));
        assert.ok(!hasEdge(graph, "src/use-cjs.js#c1", "src/cjs.js#box", "calls"));
        assert.ok(hasEdge(graph, "src/use-cjs.js#c2", "src/cjs.js#made", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use-cjs.js#c2", "src/cjs.js#Box.open", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/use-cjs.js#c3", "src/cjs.js#LIMIT", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use-cjs.js#c4", "src/cjs.js#box", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use-cjs.js#c4", "src/cjs.js#Box.open", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/use-cjs.js#c5", "src/cjs.js#made", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/use-cjs.js#c5", "src/cjs.js#Box.open", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/use-cjs.js#c6", "src/cjs.js#LIMIT", "references", "extracted"));
    });

    test("Python __init__.py singletons, Go grouped var/const, and Rust pub static/use/ASSOC_CONST preserve references cleanly", async () => {
        const graph = await buildAndLoad("values-py-go-rs", {
            "py/globals.py": [
                "from werkzeug.local import LocalProxy",
                "class App:",
                "    def route(self): return 1",
                "def _find_app() -> App: return App()",
                "current_app: App = LocalProxy(_find_app)",
                "CONFIG = {'debug': True}",
                "",
            ].join("\n"),
            "py/__init__.py": "from .globals import current_app, CONFIG\n",
            "py/use.py": [
                "import py",
                "from py import current_app, CONFIG",
                "def p_direct(): current_app.route(); return CONFIG",
                "def p_mod(): py.current_app.route(); return py.CONFIG",
                "",
            ].join("\n"),
            "go/go.mod": "module example.com/demo\n",
            "go/pkg/cmd.go": [
                "package pkg",
                "type Command struct{}",
                "func (c *Command) Execute() {}",
                "var Root = &Command{}",
                "const (",
                "    ModeA = iota",
                "    ModeB",
                ")",
                "",
            ].join("\n"),
            "go/main.go": [
                "package main",
                'import "example.com/demo/pkg"',
                "func run() int { pkg.Root.Execute(); return pkg.ModeA + pkg.ModeB }",
                "",
            ].join("\n"),
            "rs/Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "rs/src/defs.rs": [
                "use std::sync::LazyLock;",
                "pub struct Store;",
                "impl Store {",
                "    pub const TAG: usize = 3;",
                "    pub fn get(&self) -> usize { 1 }",
                "}",
                "pub static GLOBAL: LazyLock<Store> = LazyLock::new(|| Store);",
                "pub const LIMIT: usize = 10;",
                "",
            ].join("\n"),
            "rs/src/lib.rs": [
                "pub mod defs;",
                "pub use defs::{GLOBAL, LIMIT};",
                "pub fn use_rs() -> usize { GLOBAL.get() + defs::Store::TAG + LIMIT }",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "py/use.py#p_direct", "py/globals.py#current_app", "references", "extracted"));
        assert.ok(hasEdge(graph, "py/use.py#p_direct", "py/globals.py#CONFIG", "references", "extracted"));
        assert.ok(hasEdge(graph, "py/use.py#p_direct", "py/globals.py#App.route", "calls", "extracted"));
        assert.ok(!hasEdge(graph, "py/use.py#p_direct", "py/globals.py#current_app", "calls"));
        assert.ok(hasEdge(graph, "py/use.py#p_mod", "py/globals.py#current_app", "references", "extracted"));
        assert.ok(hasEdge(graph, "py/use.py#p_mod", "py/globals.py#CONFIG", "references", "extracted"));
        assert.ok(hasEdge(graph, "py/use.py#p_mod", "py/globals.py#App.route", "calls", "extracted"));

        assert.ok(hasEdge(graph, "go/main.go#run", "go/pkg/cmd.go#Root", "references", "extracted"));
        assert.ok(hasEdge(graph, "go/main.go#run", "go/pkg/cmd.go#ModeA", "references", "extracted"));
        assert.ok(hasEdge(graph, "go/main.go#run", "go/pkg/cmd.go#ModeB", "references", "extracted"));
        assert.ok(hasEdge(graph, "go/main.go#run", "go/pkg/cmd.go#Command.Execute", "calls", "extracted"));
        assert.ok(!hasEdge(graph, "go/main.go#run", "go/pkg/cmd.go#Root", "calls"));

        assert.ok(hasEdge(graph, "rs/src/lib.rs#use_rs", "rs/src/defs.rs#GLOBAL", "references", "extracted"));
        assert.ok(hasEdge(graph, "rs/src/lib.rs#use_rs", "rs/src/defs.rs#Store.TAG", "references", "extracted"));
        assert.ok(hasEdge(graph, "rs/src/lib.rs#use_rs", "rs/src/defs.rs#LIMIT", "references", "extracted"));
        assert.ok(hasEdge(graph, "rs/src/lib.rs#use_rs", "rs/src/defs.rs#Store.get", "calls", "extracted"));
        assert.ok(!hasEdge(graph, "rs/src/lib.rs#use_rs", "rs/src/defs.rs#GLOBAL", "calls"));
    });
});

describe("Wave 8 Track 8B — Deterministic TS, Rust, dup, and Precision-Locked Luau Recall", () => {
    test("TS: overloaded .use((c, next) => ...), .map/.flatMap/.filter, ReturnType<typeof fn & T['m']>, and subclass return this", async () => {
        const graph = await buildAndLoad("ts-recall", {
            "src/defs.ts": [
                "export class Ctx { json(v: unknown) { return v; } }",
                "export type Next = () => Promise<void>;",
                "export type Handler = (c: Ctx, next: Next) => Promise<void> | void;",
                "export class Router {",
                "    use(path: string, ...handlers: Handler[]): this;",
                "    use(...handlers: Handler[]): this;",
                "    use(..._args: unknown[]): this { return this; }",
                "    step() { return this; }",
                "}",
                "export class App extends Router {",
                "    listen() { return 1; }",
                "}",
                "export function makeCtx() { return new Ctx(); }",
                "export class Factory { build() { return new Ctx(); } }",
                "",
            ].join("\n"),
            "src/use.ts": [
                'import { App, Ctx, Factory, makeCtx } from "./defs";',
                "export function overloadedUseNoPath() {",
                "    const app = new App();",
                "    app.use(async (c, next) => { c.json(1); await next(); });",
                "}",
                "export function overloadedUseWithPath() {",
                "    const app = new App();",
                '    app.use("/api", async (c, next) => { c.json(2); await next(); });',
                "}",
                "export function fluentSubclass() {",
                "    const app = new App();",
                "    app.step().step().listen();",
                "}",
                "export function arrayHofs(items: readonly Ctx[]) {",
                "    items.filter((c) => Boolean(c.json(1))).map((c) => c.json(2));",
                "    items.flatMap((c) => [c]).map((c) => c.json(3));",
                "}",
                "export function retTypeFn(x: ReturnType<typeof makeCtx>) { x.json(4); }",
                'export function retTypeMethod(x: ReturnType<Factory["build"]>) { x.json(5); }',
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/use.ts#overloadedUseNoPath", "src/defs.ts#Ctx.json", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#overloadedUseWithPath", "src/defs.ts#Ctx.json", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#fluentSubclass", "src/defs.ts#Router.step", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#fluentSubclass", "src/defs.ts#App.listen", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#arrayHofs", "src/defs.ts#Ctx.json", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#retTypeFn", "src/defs.ts#Ctx.json", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/use.ts#retTypeMethod", "src/defs.ts#Ctx.json", "calls", "extracted"));
    });

    test("Rust: Deref smart-pointer unwrapping (Arc/Rc/Box/Cow/Guards/Ref/Pin) and 1-hop blanket impl<T: TraitA> TraitB for T", async () => {
        const graph = await buildAndLoad("rs-deref-blanket", {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/a.rs": [
                "pub trait TraitA { fn a_fn(&self) -> usize; }",
                "pub struct Item;",
                "impl Item { pub fn ping(&self) -> usize { 1 } }",
                "impl TraitA for Item { fn a_fn(&self) -> usize { 2 } }",
                "",
            ].join("\n"),
            "src/b.rs": [
                "use crate::a::TraitA;",
                "pub trait TraitB {",
                "    fn b_fn(&self) -> usize;",
                "    fn b_default(&self) -> usize { 9 }",
                "}",
                "impl<T> TraitB for T where T: TraitA {",
                "    fn b_fn(&self) -> usize { self.a_fn() }",
                "}",
                "",
            ].join("\n"),
            "src/lib.rs": [
                "pub mod a;",
                "pub mod b;",
                "use std::borrow::Cow;",
                "use std::cell::{Ref, RefCell, RefMut};",
                "use std::pin::Pin;",
                "use std::rc::Rc;",
                "use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};",
                "use crate::a::Item;",
                "use crate::b::TraitB;",
                "pub fn deref_all(",
                "    a: Arc<Item>,",
                "    r: Rc<Item>,",
                "    b: Box<Item>,",
                "    c: Cow<Item>,",
                "    mg: MutexGuard<Item>,",
                "    rg: RwLockReadGuard<Item>,",
                "    wg: RwLockWriteGuard<Item>,",
                "    rf: Ref<Item>,",
                "    rm: RefMut<Item>,",
                "    p: Pin<Box<Item>>,",
                ") -> usize {",
                "    a.ping() + r.ping() + b.ping() + c.ping() + mg.ping() + rg.ping() + wg.ping() + rf.ping() + rm.ping() + p.ping()",
                "}",
                "pub fn deref_from_and_try(x: Item, m: Mutex<Item>, rw: RwLock<Item>, rc: RefCell<Item>) -> usize {",
                "    let a = Arc::from(x);",
                "    let g1 = m.try_lock().unwrap();",
                "    let g2 = rw.try_read().unwrap();",
                "    let g3 = rc.try_borrow().unwrap();",
                "    a.ping() + g1.ping() + g2.ping() + g3.ping()",
                "}",
                "pub fn blanket_call(x: Item) -> usize { x.b_fn() + x.b_default() }",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/lib.rs#deref_all", "src/a.rs#Item.ping", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/lib.rs#deref_from_and_try", "src/a.rs#Item.ping", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/lib.rs#blanket_call", "src/b.rs#T.b_fn", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/lib.rs#blanket_call", "src/b.rs#TraitB.b_default", "calls", "extracted"));
    });

    test("dup: nearest directory-prefix locality and Python/TS keyword-argument tie-breakers without cross-package guessing", async () => {
        const graph = await buildAndLoad("dup-locality-kwargs", {
            "py/pkg_a/models.py": [
                "class ModelA:",
                "    def validate(self, strict_mode=False, schema_version=1): return 1",
                "",
            ].join("\n"),
            "py/pkg_b/models.py": ["class ModelB:", "    def validate(self, other_flag=False): return 2", ""].join(
                "\n",
            ),
            "py/pkg_a/sub/caller.py": [
                "def call_kw(x):",
                "    return x.validate(strict_mode=True, schema_version=2)",
                "def call_no_kw(x):",
                "    return x.validate()",
                "",
            ].join("\n"),
            "ts/pkg_a/parser.ts": [
                "export class ParserA {",
                "    parsePayload(n: number) { return n; }",
                "    build({ targetDir, minify }: { targetDir: string; minify: boolean }) { return targetDir + minify; }",
                "}",
                "",
            ].join("\n"),
            "ts/pkg_b/parser.ts": [
                "export class ParserB {",
                "    parsePayload(n: number) { return n; }",
                "    build({ legacyFlag }: { legacyFlag: boolean }) { return legacyFlag; }",
                "}",
                "",
            ].join("\n"),
            "ts/pkg_a/sub/deep/use.ts": [
                "export function useNear(x: any) { return x.parsePayload(1); }",
                'export function useKw(x: any) { return x.build({ targetDir: "dist", minify: true }); }',
                "export function usePlainBuild(x: any) { return x.build(); }",
                "",
            ].join("\n"),
            "src/a/one.ts": "export class One { computeDigest(n: number) { return n; } }\n",
            "src/b/two.ts": "export class Two { computeDigest(n: number) { return n; } }\n",
            "src/c/caller.ts": "export function unrelated(x: any) { return x.computeDigest(1); }\n",
        });

        assert.ok(hasEdge(graph, "py/pkg_a/sub/caller.py#call_kw", "py/pkg_a/models.py#ModelA.validate", "calls"));
        assert.ok(!hasEdge(graph, "py/pkg_a/sub/caller.py#call_kw", "py/pkg_b/models.py#ModelB.validate", "calls"));
        assert.ok(
            !hasEdge(graph, "py/pkg_a/sub/caller.py#call_no_kw", "py/pkg_a/models.py#ModelA.validate", "calls"),
            "common duplicate name without keyword args must not guess on untyped receiver",
        );

        assert.ok(
            hasEdge(graph, "ts/pkg_a/sub/deep/use.ts#useNear", "ts/pkg_a/parser.ts#ParserA.parsePayload", "calls"),
        );
        assert.ok(
            !hasEdge(graph, "ts/pkg_a/sub/deep/use.ts#useNear", "ts/pkg_b/parser.ts#ParserB.parsePayload", "calls"),
        );
        assert.ok(hasEdge(graph, "ts/pkg_a/sub/deep/use.ts#useKw", "ts/pkg_a/parser.ts#ParserA.build", "calls"));
        assert.ok(!hasEdge(graph, "ts/pkg_a/sub/deep/use.ts#useKw", "ts/pkg_b/parser.ts#ParserB.build", "calls"));
        assert.ok(
            !hasEdge(graph, "ts/pkg_a/sub/deep/use.ts#usePlainBuild", "ts/pkg_a/parser.ts#ParserA.build", "calls"),
        );

        // Must NOT guess across unrelated packages sharing only generic root bucket `src/`
        assert.ok(!hasEdge(graph, "src/c/caller.ts#unrelated", "src/a/one.ts#One.computeDigest", "calls"));
        assert.ok(!hasEdge(graph, "src/c/caller.ts#unrelated", "src/b/two.ts#Two.computeDigest", "calls"));
    });

    test("Luau: annotated self.sub:method(), export type T = SubMod.T, setmetatable factory, and 0-FP multi-class guard", async () => {
        const graph = await buildAndLoad("luau-deterministic-0fp", {
            "src/SubA.luau": [
                "local SubA = {}",
                "SubA.__index = SubA",
                "export type SubA = typeof(setmetatable({} :: { v: number }, SubA))",
                "function SubA.new(): SubA return setmetatable({ v = 1 }, SubA) end",
                "function SubA:ping(): number return self.v end",
                "return SubA",
                "",
            ].join("\n"),
            "src/SubB.luau": [
                "local SubB = {}",
                "SubB.__index = SubB",
                "export type SubB = typeof(setmetatable({} :: { v: number }, SubB))",
                "function SubB.new(): SubB return setmetatable({ v = 2 }, SubB) end",
                "function SubB:ping(): number return self.v end",
                "return SubB",
                "",
            ].join("\n"),
            "src/Hosts.luau": [
                "local SubA = require(script.Parent.SubA)",
                "local SubB = require(script.Parent.SubB)",
                "export type AliasA = SubA.SubA",
                "type SelfA = { sub: SubA.SubA }",
                "local HostA = {}",
                "HostA.__index = HostA",
                "function HostA.new(s: SubA.SubA)",
                "    return setmetatable({ sub = s } :: SelfA, HostA)",
                "end",
                "function HostA:run(): number",
                "    return self.sub:ping()",
                "end",
                "local HostB = {}",
                "HostB.__index = HostB",
                "function HostB.new(s: SubB.SubB)",
                "    local self = setmetatable({} :: { sub: SubB.SubB }, HostB)",
                "    self.sub = s",
                "    return self",
                "end",
                "function HostB:run(): number",
                "    return self.sub:ping()",
                "end",
                "local OpOnly = {}",
                "OpOnly.__add = function(a, b) return a end",
                "function OpOnly.make(s: SubA.SubA) return setmetatable({ sub = s } :: SelfA, OpOnly) end",
                "function OpOnly:run(): number return self.sub:ping() end",
                "return { HostA = HostA, HostB = HostB, OpOnly = OpOnly }",
                "",
            ].join("\n"),
            "src/Factory.luau": [
                "local Widget = {}",
                "Widget.__index = Widget",
                "function Widget:draw(): number return 1 end",
                "local function makeWidget() return setmetatable({}, Widget) end",
                "return { makeWidget = makeWidget }",
                "",
            ].join("\n"),
            "src/Main.luau": [
                "local Hosts = require(script.Parent.Hosts)",
                "local Factory = require(script.Parent.Factory)",
                "local function main(a: Hosts.AliasA)",
                "    local w = Factory.makeWidget()",
                "    return a:ping() + w:draw()",
                "end",
                "return { main = main }",
                "",
            ].join("\n"),
        });

        // Annotated self.sub:ping() resolves cleanly to the EXACT matching class
        assert.ok(hasEdge(graph, "src/Hosts.luau#HostA.run", "src/SubA.luau#ping", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/Hosts.luau#HostB.run", "src/SubB.luau#ping", "calls", "extracted"));
        // 0-FP Multi-Class Guard: ZERO cross-class leakage!
        assert.ok(
            !hasEdge(graph, "src/Hosts.luau#HostA.run", "src/SubB.luau#ping"),
            "HostA:run must NOT leak to SubB:ping",
        );
        assert.ok(
            !hasEdge(graph, "src/Hosts.luau#HostB.run", "src/SubA.luau#ping"),
            "HostB:run must NOT leak to SubA:ping",
        );
        // 0-FP Operator-metatable Guard: OpOnly has no __index = OpOnly, so must NOT attach SelfA cast
        assert.ok(
            !hasEdge(graph, "src/Hosts.luau#OpOnly.run", "src/SubA.luau#ping"),
            "operator metatable without __index must NOT attach self cast type",
        );

        // Explicit export type AliasA = SubA.SubA cross-file type reference + factory return setmetatable
        assert.ok(hasEdge(graph, "src/Hosts.luau#AliasA", "src/SubA.luau#SubA", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/Main.luau#main", "src/Hosts.luau#AliasA", "references", "extracted"));
        assert.ok(hasEdge(graph, "src/Main.luau#main", "src/SubA.luau#ping", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/Main.luau#main", "src/Factory.luau#makeWidget", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/Main.luau#main", "src/Factory.luau#Widget.draw", "calls", "extracted"));
    });
});
