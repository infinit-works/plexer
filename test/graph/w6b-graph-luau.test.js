import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { buildGraph } from "../../src/graph/build.js";
import { extractGeneric } from "../../src/graph/generic.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { resolveLuauEdges } from "../../src/graph/luau/resolve-edges.js";
import { Evaluator } from "../../src/graph/types/evaluate.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

const tempDirs = [];

function makeRepo(prefix, files) {
    const root = mkdtempSync(join(tmpdir(), `plexer-w6b-${prefix}-`));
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
        const dir = tempDirs.pop();
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("Wave 6B — Non-Luau value recall, scope-graph tie-breaking, and usage-driven inference", () => {
    test("VAL-1: retains exported module-level stored constants/values while dropping instance fields and local scratch vars", async () => {
        const graph = await buildAndLoad("val-stored", {
            "src/constants.ts": [
                "export const DEFAULT_TIMEOUT = 5000;",
                "export const RETRY_POLICY = { attempts: 3 };",
                "export class Worker {",
                "    static readonly DEFAULT_TAG = 'main';",
                "    status = DEFAULT_TIMEOUT;",
                "}",
                "",
            ].join("\n"),
            "src/use.ts": [
                "import { DEFAULT_TIMEOUT, RETRY_POLICY, Worker } from './constants';",
                "import * as Consts from './constants';",
                "export function run(w: Worker) {",
                "    const localScratch = DEFAULT_TIMEOUT;",
                "    const cached = RETRY_POLICY;",
                "    const qual = Consts.DEFAULT_TIMEOUT;",
                "    const tag = Worker.DEFAULT_TAG;",
                "    const st = w.status;",
                "    return [localScratch, cached, qual, tag, st];",
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/use.ts#run", "src/constants.ts#DEFAULT_TIMEOUT", "references"));
        assert.ok(hasEdge(graph, "src/use.ts#run", "src/constants.ts#RETRY_POLICY", "references"));
        assert.ok(hasEdge(graph, "src/use.ts#run", "src/constants.ts#Worker.DEFAULT_TAG", "references"));
        // Instance field w.status must NOT spuriously reference DEFAULT_TIMEOUT through field storage alone.
        const fieldOnly = await buildAndLoad("val-field-guard", {
            "src/constants.ts": [
                "export const DEFAULT_STATUS = 1;",
                "export class Task { status = DEFAULT_STATUS; }",
                "",
            ].join("\n"),
            "src/reader.ts": [
                "import { Task } from './constants';",
                "export function readStatus(t: Task) { return t.status; }",
                "",
            ].join("\n"),
        });
        assert.ok(
            !hasEdge(fieldOnly, "src/reader.ts#readStatus", "src/constants.ts#DEFAULT_STATUS"),
            "instance field access t.status must not leak to its initializer constant DEFAULT_STATUS",
        );
    });

    test("REP-1: scope-graph tie-breaks repeated names by direct import, 1-hop barrel, same dir, and arity, dropping true ties", async () => {
        const graph = await buildAndLoad("rep-tiebreak", {
            "src/direct/a.js": "export class A { dispatchCustom(x) { return x; } }\n",
            "src/other/b.js": "export class B { dispatchCustom(x) { return x; } }\n",
            "src/barrel/impl.js": "export class Impl { barrelCustom(x) { return x; } }\n",
            "src/barrel/index.js": "export { Impl } from './impl.js';\n",
            "src/far/decoy.js": "export class Far { barrelCustom(x) { return x; } }\n",
            "src/samepkg/local.js": "export class Local { samePkgCustom(x) { return x; } }\n",
            "src/distant/remote.js": "export class Remote { samePkgCustom(x) { return x; } }\n",
            "src/tied/one.js": "export class One { trulyTiedCustom(x) { return x; } }\n",
            "src/tied/two.js": "export class Two { trulyTiedCustom(x) { return x; } }\n",
            "src/direct/caller.js": [
                "import { A } from './a.js';",
                "export function callDirect(obj) { void A; return obj.dispatchCustom(1); }",
                "",
            ].join("\n"),
            "src/useBarrel.js": [
                "import { Impl } from './barrel/index.js';",
                "export function callBarrel(obj) { void Impl; return obj.barrelCustom(1); }",
                "",
            ].join("\n"),
            "src/samepkg/caller.js": "export function callSamePkg(obj) { return obj.samePkgCustom(1); }\n",
            "src/ambig.js": "export function callTied(obj) { return obj.trulyTiedCustom(1); }\n",
        });

        assert.ok(hasEdge(graph, "src/direct/caller.js#callDirect", "src/direct/a.js#A.dispatchCustom", "calls"));
        assert.ok(!hasEdge(graph, "src/direct/caller.js#callDirect", "src/other/b.js#B.dispatchCustom"));
        assert.ok(hasEdge(graph, "src/useBarrel.js#callBarrel", "src/barrel/impl.js#Impl.barrelCustom", "calls"));
        assert.ok(!hasEdge(graph, "src/useBarrel.js#callBarrel", "src/far/decoy.js#Far.barrelCustom"));
        assert.ok(
            hasEdge(graph, "src/samepkg/caller.js#callSamePkg", "src/samepkg/local.js#Local.samePkgCustom", "calls"),
        );
        assert.ok(!hasEdge(graph, "src/samepkg/caller.js#callSamePkg", "src/distant/remote.js#Remote.samePkgCustom"));
        assert.ok(!hasEdge(graph, "src/ambig.js#callTied", "src/tied/one.js#One.trulyTiedCustom"));
        assert.ok(!hasEdge(graph, "src/ambig.js#callTied", "src/tied/two.js#Two.trulyTiedCustom"));
    });

    test("TYPIFY-1: usage-driven parameter inference matches unique structural classes and rejects trivial/ambiguous shapes", async () => {
        const graph = await buildAndLoad("typify-infer", {
            "src/db.js": [
                "export class TxConn {",
                "    beginTx() { return 1; }",
                "    commitTx() { return 2; }",
                "}",
                "export class DictLike {",
                "    get(k) { return k; }",
                "    clear() { return 0; }",
                "}",
                "export class DupA {",
                "    startJob() {}",
                "    finishJob() {}",
                "}",
                "export class DupB {",
                "    startJob() {}",
                "    finishJob() {}",
                "}",
                "",
            ].join("\n"),
            "src/app.js": [
                "import { TxConn, DictLike, DupA, DupB } from './db.js';",
                "export function keepImported() { return [TxConn, DictLike, DupA, DupB]; }",
                "export function runTx(conn) {",
                "    conn.beginTx();",
                "    return conn.commitTx();",
                "}",
                "export function useStdDict(opts) {",
                "    opts.clear();",
                "    return opts.get('a');",
                "}",
                "export function runAmbig(job) {",
                "    job.startJob();",
                "    job.finishJob();",
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/app.js#runTx", "src/db.js#TxConn.beginTx", "calls"));
        assert.ok(hasEdge(graph, "src/app.js#runTx", "src/db.js#TxConn.commitTx", "calls"));
        assert.ok(
            !hasEdge(graph, "src/app.js#useStdDict", "src/db.js#DictLike.clear"),
            "trivial stdlib-like member names must not trigger structural param inference",
        );
        assert.ok(!hasEdge(graph, "src/app.js#runAmbig", "src/db.js#DupA.startJob"));
        assert.ok(!hasEdge(graph, "src/app.js#runAmbig", "src/db.js#DupB.startJob"));
    });
});

describe("Wave 6B — Language-specific precision wins (Rust, Go, TypeScript, Python)", () => {
    test("RS-W6B: Rust trait default methods, supertraits, multi-bound blanket impls, Deref, Arc/Box/LazyLock", async () => {
        const graph = await buildAndLoad("rust-w6b", {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": [
                "use std::ops::Deref;",
                "use std::sync::{Arc, LazyLock};",
                'pub trait Named { fn name(&self) -> &str { "anon" } }',
                "pub trait Greet where Self: Named { fn greet(&self) -> &str { self.name() } }",
                "pub trait TagA { fn a(&self) {} }",
                "pub trait TagB { fn b(&self) {} }",
                "pub trait Combined { fn combine(&self); }",
                "impl<T: TagA + TagB> Combined for T { fn combine(&self) { self.a(); self.b(); } }",
                "pub struct Engine;",
                "impl Engine { pub fn ignite(&self) {} }",
                "impl Named for Engine {}",
                "impl Greet for Engine {}",
                "impl TagA for Engine {}",
                "impl TagB for Engine {}",
                "pub struct Guard(Engine);",
                "impl Deref for Guard { type Target = Engine; fn deref(&self) -> &Self::Target { &self.0 } }",
                "static GLOBAL: LazyLock<Engine> = LazyLock::new(|| Engine);",
                "pub fn drive(g: Guard) {",
                "    let arc = Arc::new(Engine);",
                "    let cloned = Arc::clone(&arc);",
                "    cloned.ignite();",
                "    cloned.greet();",
                "    cloned.combine();",
                "    g.ignite();",
                "    GLOBAL.ignite();",
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/lib.rs#drive", "src/lib.rs#Engine.ignite", "calls"));
        assert.ok(hasEdge(graph, "src/lib.rs#drive", "src/lib.rs#Greet.greet", "calls"));
        assert.ok(hasEdge(graph, "src/lib.rs#drive", "src/lib.rs#T.combine", "calls"));
        assert.ok(hasEdge(graph, "src/lib.rs#Greet.greet", "src/lib.rs#Named.name", "calls"));
    });

    test("GO-W6B: Go cross-package embedded struct method promotion and variadic functional options", async () => {
        const graph = await buildAndLoad("go-w6b", {
            "go.mod": "module example.com/demo\n\ngo 1.22\n",
            "core/base.go": [
                "package core",
                "type Base struct{}",
                "func (b *Base) Start() {}",
                "type Config struct{ Name string }",
                "func (c *Config) ApplyTag() {}",
                "type Option func(*Config)",
                "func NewServer(opts ...Option) *Config {",
                "    cfg := &Config{}",
                "    for _, opt := range opts { opt(cfg) }",
                "    return cfg",
                "}",
                "",
            ].join("\n"),
            "app/app.go": [
                "package app",
                'import "example.com/demo/core"',
                "type Service struct { core.Base }",
                "func Run(s *Service) {",
                "    s.Start()",
                "    core.NewServer(func(c *core.Config) { c.ApplyTag() })",
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "app/app.go#Run", "core/base.go#Base.Start", "calls"));
        assert.ok(hasEdge(graph, "app/app.go#Run", "core/base.go#NewServer", "calls"));
        assert.ok(hasEdge(graph, "app/app.go#Run", "core/base.go#Config.ApplyTag", "calls"));
    });

    test("TS-W6B: TypeScript fluent this, ReturnType/InstanceType/Awaited/Parameters, typeof, async Promise, HOF callbacks", async () => {
        const graph = await buildAndLoad("ts-w6b", {
            "src/builder.ts": [
                "export class Builder {",
                "    step() { return this; }",
                "    finish() { return 42; }",
                "}",
                "export function makeBuilder() { return new Builder(); }",
                "export async function fetchBuilder() { return new Builder(); }",
                "export function acceptBuilder(b: Builder) { return b.finish(); }",
                "export function withItem<T>(item: T, fn: (x: T) => void) { fn(item); }",
                "",
            ].join("\n"),
            "src/use.ts": [
                "import { Builder, makeBuilder, fetchBuilder, acceptBuilder, withItem } from './builder';",
                "type Made = ReturnType<typeof makeBuilder>;",
                "type Inst = InstanceType<typeof Builder>;",
                "type AwaitedB = Awaited<ReturnType<typeof fetchBuilder>>;",
                "type FirstArg = Parameters<typeof acceptBuilder>[0];",
                "export async function run(a: Made, b: Inst, c: AwaitedB, d: FirstArg) {",
                "    a.step().finish();",
                "    b.finish();",
                "    c.finish();",
                "    d.finish();",
                "    const fetched = await fetchBuilder();",
                "    fetched.step();",
                "    withItem(makeBuilder(), (x) => { x.finish(); });",
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/use.ts#run", "src/builder.ts#Builder.step", "calls"));
        assert.ok(hasEdge(graph, "src/use.ts#run", "src/builder.ts#Builder.finish", "calls"));
        assert.ok(hasEdge(graph, "src/use.ts#run", "src/builder.ts#fetchBuilder", "calls"));
        assert.ok(hasEdge(graph, "src/use.ts#run", "src/builder.ts#withItem", "calls"));
    });

    test("PY-W6B: Python @decorator wrapped objects, @dataclass default_factory, TypedDict subscript/get, 2-arg super & C3 MRO", async () => {
        const graph = await buildAndLoad("py-w6b", {
            "pkg/models.py": [
                "from dataclasses import dataclass, field",
                "from typing import TypedDict",
                "class Engine:",
                "    def ignite(self): return True",
                "class Command:",
                "    def execute(self): return 1",
                "def command(fn) -> Command:",
                "    return Command()",
                "@dataclass",
                "class Holder:",
                "    engine = field(default_factory=Engine)",
                'Bundle = TypedDict("Bundle", {"engine": Engine})',
                "class Root:",
                "    def ping(self): return 'root'",
                "class Left(Root):",
                "    def ping(self): return super(Left, self).ping()",
                "class Right(Root):",
                "    def ping(self): return 'right'",
                "class Diamond(Left, Right):",
                "    def run(self): return super().ping()",
                "",
            ].join("\n"),
            "pkg/app.py": [
                "from pkg.models import command, Holder, Bundle, Diamond",
                "@command",
                "def deploy():",
                "    pass",
                "def use_all(h: Holder, b: Bundle, d: Diamond):",
                "    deploy.execute()",
                "    h.engine.ignite()",
                '    b["engine"].ignite()',
                '    b.get("engine").ignite()',
                "    d.run()",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "pkg/app.py#use_all", "pkg/models.py#Command.execute", "calls"));
        assert.ok(hasEdge(graph, "pkg/app.py#use_all", "pkg/models.py#Engine.ignite", "calls"));
        assert.ok(hasEdge(graph, "pkg/app.py#use_all", "pkg/models.py#Diamond.run", "calls"));
        assert.ok(hasEdge(graph, "pkg/models.py#Left.ping", "pkg/models.py#Root.ping", "calls"));
        assert.ok(hasEdge(graph, "pkg/models.py#Diamond.run", "pkg/models.py#Left.ping", "calls"));
    });
});

describe("Wave 6B — Luau unification onto Plexer core scope/type engine", () => {
    test("LUAU-W6B-1: export type intersections/generics/arrays/maps, return nil type modules, and zero phantom type refs on typed values", async () => {
        const graph = await buildAndLoad("luau-w6b-types", {
            "src/Item.luau": [
                "local Item = {}",
                "Item.__index = Item",
                "function Item.new(id: number)",
                "    return setmetatable({ id = id }, Item)",
                "end",
                "function Item:render(): string",
                "    return tostring(self.id)",
                "end",
                "return Item",
                "",
            ].join("\n"),
            "src/Types.luau": [
                "local Item = require(script.Parent.Item)",
                "export type Base = { tag: string }",
                "export type Box<T> = { inner: T }",
                "export type TaggedBox<T> = Base & Box<T>",
                "export type Registry = { [string]: typeof(Item.new(0)) }",
                "return nil",
                "",
            ].join("\n"),
            "src/Factory.luau": [
                "local Types = require(script.Parent.Types)",
                "local Item = require(script.Parent.Item)",
                "local Factory = {}",
                "function Factory.makeBox(id: number): Types.TaggedBox<typeof(Item.new(0))>",
                "    return { tag = 'ok', inner = Item.new(id) }",
                "end",
                "function Factory.consume(box: Types.TaggedBox<typeof(Item.new(0))>): string",
                "    return box.inner:render()",
                "end",
                "return Factory",
                "",
            ].join("\n"),
            "src/App.luau": [
                "local Factory = require(script.Parent.Factory)",
                "local function run()",
                "    local b = Factory.makeBox(7)",
                "    local s = b.inner:render()",
                "    return Factory.consume(b), s",
                "end",
                "return { run = run }",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/Factory.luau#makeBox", "src/Types.luau#TaggedBox", "references"));
        assert.ok(hasEdge(graph, "src/App.luau#run", "src/Factory.luau#makeBox", "calls"));
        assert.ok(hasEdge(graph, "src/App.luau#run", "src/Factory.luau#consume", "calls"));
        assert.ok(hasEdge(graph, "src/App.luau#run", "src/Item.luau#render", "calls"));
        // Passing typed value `b` to Factory.consume(b) must NOT emit a phantom reference to Types.luau#TaggedBox.
        assert.ok(
            !hasEdge(graph, "src/App.luau#run", "src/Types.luau#TaggedBox"),
            "passing an instance of a Luau export type as an argument must not emit a phantom type reference",
        );
    });

    test("LUAU-W6B-2: multi-level metatable OOP subclassing, method overrides, and fluent return self", async () => {
        const graph = await buildAndLoad("luau-w6b-oop", {
            "src/Base.luau": [
                "local Base = {}",
                "Base.__index = Base",
                "function Base.new()",
                "    return setmetatable({ ready = true }, Base)",
                "end",
                "function Base:reset()",
                "    return self",
                "end",
                "function Base:describe(): string",
                "    return 'base'",
                "end",
                "return Base",
                "",
            ].join("\n"),
            "src/Sub.luau": [
                "local Base = require(script.Parent.Base)",
                "local Sub = setmetatable({}, Base)",
                "Sub.__index = Sub",
                "function Sub.new(label: string)",
                "    return setmetatable({ label = label }, Sub)",
                "end",
                "function Sub:describe(): string",
                "    return self.label",
                "end",
                "function Sub:extra(): number",
                "    return 1",
                "end",
                "return Sub",
                "",
            ].join("\n"),
            "src/Use.luau": [
                "local Sub = require(script.Parent.Sub)",
                "local function run()",
                "    local s = Sub.new('hi')",
                "    local same = s:reset()",
                "    return same:describe(), same:extra()",
                "end",
                "return { run = run }",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/Use.luau#run", "src/Sub.luau#new", "calls"));
        assert.ok(hasEdge(graph, "src/Use.luau#run", "src/Base.luau#reset", "calls"));
        assert.ok(hasEdge(graph, "src/Use.luau#run", "src/Sub.luau#describe", "calls"));
        assert.ok(hasEdge(graph, "src/Use.luau#run", "src/Sub.luau#extra", "calls"));
        // Sub overrides describe(); Sub instance must resolve to Sub#describe, not Base#describe.
        assert.ok(!hasEdge(graph, "src/Use.luau#run", "src/Base.luau#describe"));
        // Same-file metatable boilerplate must not self-reference Base/Sub module tables.
        assert.ok(!hasEdge(graph, "src/Base.luau#new", "src/Base.luau#Base"));
        assert.ok(!hasEdge(graph, "src/Sub.luau#new", "src/Sub.luau#Sub"));
    });

    test("LUAU-W6B-3: pcall tuple, table.freeze, ipairs loop flow, local shadowing builtins, and private callback array dispatch", async () => {
        const graph = await buildAndLoad("luau-w6b-flow", {
            "src/Worker.luau": [
                "local Worker = {}",
                "Worker.__index = Worker",
                "function Worker.new()",
                "    return setmetatable({}, Worker)",
                "end",
                "function Worker:execute(): number",
                "    return 1",
                "end",
                "return Worker",
                "",
            ].join("\n"),
            "src/Registry.luau": [
                "local M = {}",
                "local function privateCheckA() return 1 end",
                "local function privateCheckB() return 2 end",
                "M.checks = {",
                "    { run = privateCheckA },",
                "    { run = privateCheckB },",
                "}",
                "return M",
                "",
            ].join("\n"),
            "src/Main.luau": [
                "local Worker = require(script.Parent.Worker)",
                "local Registry = require(script.Parent.Registry)",
                "local function unpack(n: number): number",
                "    return n + 1",
                "end",
                "local function run(idx: number, unknownDot: any)",
                "    local ok, w = pcall(Worker.new)",
                "    local frozen = table.freeze({ w })",
                "    for _, item in ipairs(frozen) do",
                "        item:execute()",
                "    end",
                "    local c = Registry.checks[idx]",
                "    c.run()",
                "    unknownDot.execute()",
                "    return ok, unpack(idx)",
                "end",
                "return { run = run }",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/Main.luau#run", "src/Worker.luau#new", "calls"));
        assert.ok(hasEdge(graph, "src/Main.luau#run", "src/Worker.luau#execute", "calls"));
        // Local function shadowing global `unpack` must resolve to same-file `unpack`.
        assert.ok(hasEdge(graph, "src/Main.luau#run", "src/Main.luau#unpack", "calls"));
        // Value semantics: Worker.new() references returned module table Worker.
        assert.ok(hasEdge(graph, "src/Main.luau#run", "src/Worker.luau#Worker", "references"));
        // Private callback array dispatch is tagged interface_dispatch (not extracted direct call).
        assert.ok(
            !hasEdge(graph, "src/Main.luau#run", "src/Registry.luau#privateCheckA", "calls", "extracted"),
            "polymorphic private callback array dispatch must not be emitted as extracted",
        );
    });

    test("LUAU-W6B-4: dot calls on untyped receivers never trigger global fallback while DI chunkParam + shadows stay exact", async () => {
        const graph = await buildAndLoad("luau-w6b-guards", {
            "src/Util.luau": [
                "local Util = {}",
                "function Util.uniqueCompoundHelper(x: number): number",
                "    return x * 2",
                "end",
                "return Util",
                "",
            ].join("\n"),
            "src/init.luau": ["local Util = require(script.Util)", "return { Util = Util }", ""].join("\n"),
            "src/Feature.luau": [
                "return function(app)",
                "    function app.validCall(n)",
                "        return app.Util.uniqueCompoundHelper(n)",
                "    end",
                "    function app.untypedDot(unknownArg)",
                "        return unknownArg.uniqueCompoundHelper(1)",
                "    end",
                "    function app.shadowedParam(app)",
                "        return app.Util.uniqueCompoundHelper(1)",
                "    end",
                "end",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/Feature.luau#validCall", "src/Util.luau#uniqueCompoundHelper", "calls"));
        assert.ok(
            !hasEdge(graph, "src/Feature.luau#untypedDot", "src/Util.luau#uniqueCompoundHelper"),
            "dot call on untyped receiver must not trigger loose global fallback",
        );
        assert.ok(
            !hasEdge(graph, "src/Feature.luau#shadowedParam", "src/Util.luau#uniqueCompoundHelper"),
            "inner parameter shadowing DI chunkParam must block barrel resolution",
        );
    });

    test("LUAU-W6B-5: barrel 1-hop tie-break, standalone resolveLuauEdges guess path, and pcall(require, ...) tuple", async () => {
        // 1. Barrel 1-hop tie-break with >1 repo candidates for untyped colon method must not crash and must pick barrel target.
        const barrelGraph = await buildAndLoad("luau-w6b-barrel-tiebreak", {
            "src/Barrel/Real.luau": [
                "local Real = {}",
                "Real.__index = Real",
                "function Real:sharedAction() return 1 end",
                "return Real",
                "",
            ].join("\n"),
            "src/Barrel/init.luau": ["local Real = require(script.Real)", "return { Real = Real }", ""].join("\n"),
            "src/Other/Decoy.luau": [
                "local Decoy = {}",
                "Decoy.__index = Decoy",
                "function Decoy:sharedAction() return 2 end",
                "return Decoy",
                "",
            ].join("\n"),
            "src/App.luau": [
                "local Barrel = require(script.Parent.Barrel)",
                "local function run(x)",
                "    local _ = Barrel",
                "    return x:sharedAction()",
                "end",
                "return { run = run }",
                "",
            ].join("\n"),
        });
        assert.ok(hasEdge(barrelGraph, "src/App.luau#run", "src/Barrel/Real.luau#sharedAction", "calls"));
        assert.ok(!hasEdge(barrelGraph, "src/App.luau#run", "src/Other/Decoy.luau#sharedAction"));

        // 2. Standalone resolveLuauEdges (resIdx = null, used by blast/project.js) guess path must return Node without crashing.
        await warmGrammars(["src/Service.luau"]);
        const svcEx = extractGeneric(
            "src/Service.luau",
            "local Service = {}\nfunction Service:uniqueRemoteSync() return 1 end\nreturn Service\n",
            "luau",
        );
        const callerEx = extractGeneric(
            "src/Caller.luau",
            "local function run(x) return x:uniqueRemoteSync() end\nreturn { run = run }\n",
            "luau",
        );
        const standaloneLinks = [];
        resolveLuauEdges(
            [...svcEx.nodes, ...callerEx.nodes],
            [...svcEx.rawEdges, ...callerEx.rawEdges],
            (source, target, relation, confidence, _isType, line) => {
                standaloneLinks.push({ source, target, relation, confidence, line });
            },
            {},
        );
        assert.ok(
            standaloneLinks.some(
                (l) =>
                    l.source === "src/Caller.luau#run" &&
                    l.target === "src/Service.luau#uniqueRemoteSync" &&
                    l.relation === "calls",
            ),
            "standalone resolveLuauEdges guess path must resolve unique untyped colon method without throwing",
        );

        // 3. pcall(require, ...) tuple destructuring must resolve calls on the required module.
        const pcallGraph = await buildAndLoad("luau-w6b-pcall-require", {
            "src/Mod.luau": ["local Mod = {}", "function Mod.ping(): number return 42 end", "return Mod", ""].join(
                "\n",
            ),
            "src/Main.luau": [
                "local ok, Mod = pcall(require, script.Parent.Mod)",
                "local function run()",
                "    if ok then return Mod.ping() end",
                "    return 0",
                "end",
                "return { run = run }",
                "",
            ].join("\n"),
        });
        assert.ok(hasEdge(pcallGraph, "src/Main.luau#run", "src/Mod.luau#ping", "calls"));
    });

    test("LUAU-W6B-6: calling an extended Luau table with declared members does not overflow Evaluator.result", async () => {
        const graph = await buildAndLoad("luau-w6b-callable-table", {
            "src/Callable.luau": [
                "local Callable = {}",
                "Callable.Sub = {}",
                "function Callable.helper(): number",
                "    return 1",
                "end",
                "function Callable.Sub.ping(): number",
                "    return Callable.helper()",
                "end",
                "setmetatable(Callable, {",
                "    __call = function(_, x: number)",
                "        return x + Callable.helper()",
                "    end,",
                "})",
                "local selfResult = Callable(41)",
                "local subResult = Callable.Sub()",
                "return Callable",
                "",
            ].join("\n"),
            "src/Consumer.luau": [
                "local Callable = require(script.Parent.Callable)",
                "local function run(): number",
                "    local a = Callable(10)",
                "    local b = Callable.Sub()",
                "    return Callable.helper() + Callable.Sub.ping() + (a or 0) + (b or 0)",
                "end",
                "return { run = run }",
                "",
            ].join("\n"),
        });
        assert.ok(hasEdge(graph, "src/Consumer.luau#run", "src/Callable.luau#helper", "calls"));
        assert.ok(hasEdge(graph, "src/Consumer.luau#run", "src/Callable.luau#Sub.ping", "calls"));

        // Direct indirect-cycle guard on Evaluator.result (A -> B -> A via param.bound and called())
        const ev = new Evaluator({ file: () => ({ language: {} }), parts: (n) => [n], variants: (n) => [n] });
        const cycleA = { param: 0, bound: null };
        const cycleB = { param: 1, bound: cycleA };
        cycleA.bound = cycleB;
        assert.equal(ev.result(cycleA, 0), null, "indirect param.bound cycle must terminate with null");
        const selfCalled = {
            node: { id: "a.luau#T", kind: "variable", path: "a.luau" },
            called: () => selfCalled,
        };
        assert.equal(ev.result(selfCalled, 0), null, "self-returning called() must terminate with null");
    });
});
