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
    test("L1: follows transitive Luau barrel member re-exports as interface_dispatch with cycle safety and no factoryClass leak", async () => {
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
            hasEdge(graph, "src/Caller.luau#run", "src/Leaf.luau#compute", "calls", "interface_dispatch"),
            "transitive barrel alias forwarding must stay interface_dispatch (not extracted)",
        );
        assert.ok(
            !hasEdge(graph, "src/Caller.luau#run", "src/Leaf.luau#compute", "calls", "extracted"),
            "2-hop barrel alias must not promote to extracted",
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

        // factoryClass calls inside a helper must not pollute aliasTargets for callers of that helper.
        const factory = await buildAndLoad("luau-l1-factory-guard", {
            "src/Enemy.luau": [
                "local Enemy = {}",
                "Enemy.__index = Enemy",
                "function Enemy.new() return setmetatable({}, Enemy) end",
                "return Enemy",
                "",
            ].join("\n"),
            "src/Registry.luau": [
                "local Registry = {}",
                "for _, child in script.Parent:GetChildren() do local _ = child end",
                "function Registry.new(kind: string) return {} end",
                "return Registry",
                "",
            ].join("\n"),
            "src/Builder.luau": [
                "local Registry = require(script.Parent.Registry)",
                "local Builder = {}",
                'function Builder.spawn() return Registry.new("Enemy") end',
                "return Builder",
                "",
            ].join("\n"),
            "src/Game.luau": [
                "local Builder = require(script.Parent.Builder)",
                "local function main() return Builder.spawn() end",
                "return { main = main }",
                "",
            ].join("\n"),
        });
        assert.ok(hasEdge(factory, "src/Game.luau#main", "src/Builder.luau#spawn", "calls"));
        assert.ok(
            !hasEdge(factory, "src/Game.luau#main", "src/Enemy.luau#new"),
            "caller of Builder.spawn must not inherit a bogus call edge to Enemy.new via aliasTargets",
        );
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

    test("L7b/L8/L9 precision guards: zero false-positive edges on polymorphic interfaces, non-chunk barrels, and parenthesized any-cast require", async () => {
        const graph = await buildAndLoad("luau-precision-guards", {
            "src/Types.luau": [
                "export type GraphObject = {",
                "    _evaluate: (self: GraphObject) -> boolean,",
                "    getValue: (self: GraphObject) -> any,",
                "    addDependent: (self: GraphObject, dep: GraphObject) -> (),",
                "    destroyNode: (self: GraphObject) -> (),",
                "}",
                "export type Scope = {",
                "    doCleanup: (self: Scope) -> (),",
                "}",
                "return nil",
                "",
            ].join("\n"),
            "src/Value.luau": [
                "local Types = require(script.Parent.Types)",
                "local Value = {}",
                "Value.__index = Value",
                "export type Value<T> = typeof(setmetatable({} :: { _value: T }, Value))",
                "function Value.new<T>(v: T): Value<T> return setmetatable({ _value = v }, Value) end",
                "function Value:_evaluate(): boolean return false end",
                "function Value:getValue() return self._value end",
                "function Value:addDependent(dep: Types.GraphObject) end",
                "function Value:destroyNode() end",
                "return Value",
                "",
            ].join("\n"),
            "src/Computed.luau": [
                "local Computed = {}",
                "Computed.__index = Computed",
                "export type Computed<T> = typeof(setmetatable({} :: { _fn: () -> T }, Computed))",
                "function Computed.new<T>(fn: () -> T): Computed<T> return setmetatable({ _fn = fn }, Computed) end",
                "function Computed:_evaluate(): boolean return true end",
                "function Computed:getValue() return self._fn() end",
                "function Computed:destroyNode() end",
                "return Computed",
                "",
            ].join("\n"),
            "src/UnrelatedTree.luau": [
                "local Tree = {}",
                "Tree.__index = Tree",
                "function Tree:doCleanup() end",
                "return Tree",
                "",
            ].join("\n"),
            "src/AnyMod.luau": [
                "local AnyMod = {}",
                "function AnyMod.escapedHelper() return 1 end",
                "return AnyMod",
                "",
            ].join("\n"),
            "src/Config.luau": ["return { flag = false }", ""].join("\n"),
            "src/SideEffect.luau": [
                "local Config = require(script.Parent.Config)",
                "Config.flag = true",
                "local Side = {}",
                "function Side.secretInternal() return 99 end",
                "return Side",
                "",
            ].join("\n"),
            "src/init.luau": [
                "local Value = require(script.Value)",
                "local Computed = require(script.Computed)",
                "return { Value = Value, Computed = Computed }",
                "",
            ].join("\n"),
            "src/Scheduler.luau": [
                "local Types = require(script.Parent.Types)",
                "local Value = require(script.Parent.Value)",
                "local Computed = require(script.Parent.Computed)",
                "local Lib = require(script.Parent)",
                "local AnyEsc: any = (require)(script.Parent.AnyMod)",
                "local Scheduler = {}",
                "function Scheduler.tick(obj: Types.GraphObject, scope: Types.Scope, v: Value.Value<number>, c: Computed.Computed<number>)",
                "    obj:_evaluate()",
                "    obj:getValue()",
                "    obj:addDependent(obj)",
                "    obj:destroyNode()",
                "    scope:doCleanup()",
                "    local _ = Lib.secretInternal()",
                "    AnyEsc.escapedHelper()",
                "    return v:getValue(), c:getValue()",
                "end",
                "return Scheduler",
                "",
            ].join("\n"),
        });

        // Concrete typeof-typed instances still resolve accurately to their own classes with zero cross-class leakage.
        assert.ok(hasEdge(graph, "src/Scheduler.luau#tick", "src/Value.luau#getValue", "calls", "extracted"));
        assert.ok(hasEdge(graph, "src/Scheduler.luau#tick", "src/Computed.luau#getValue", "calls", "extracted"));

        // Polymorphic structural interface calls must NOT guess concrete classes.
        assert.ok(
            !hasEdge(graph, "src/Scheduler.luau#tick", "src/Value.luau#_evaluate"),
            "polymorphic interface call obj:_evaluate() must not guess Value#_evaluate",
        );
        assert.ok(
            !hasEdge(graph, "src/Scheduler.luau#tick", "src/Value.luau#addDependent"),
            "polymorphic interface call obj:addDependent() must not guess Value#addDependent",
        );
        assert.ok(
            !hasEdge(graph, "src/Scheduler.luau#tick", "src/Value.luau#destroyNode"),
            "polymorphic interface call obj:destroyNode() must not guess Value#destroyNode",
        );
        assert.ok(
            !hasEdge(graph, "src/Scheduler.luau#tick", "src/UnrelatedTree.luau#doCleanup"),
            "structural scope:doCleanup() must not guess UnrelatedTree#doCleanup",
        );
        assert.ok(
            !hasEdge(graph, "src/Scheduler.luau#tick", "src/AnyMod.luau#escapedHelper"),
            "parenthesized (require) with : any escape hatch must not emit false-positive call edge",
        );
        assert.ok(
            !hasEdge(graph, "src/Scheduler.luau#tick", "src/SideEffect.luau#secretInternal"),
            "non-chunk-param file mutating a sibling module must not leak symbols onto barrel init.luau",
        );
    });

    test("Wave 7.2 precision guards: L1 1-hop alias tier, L2 runtime typeof & union self, L3 non-__index metatables, L4/L6/L7a/L7b", async () => {
        // 1. L1: 1-hop direct barrel aliases (same-name & renamed) must stay interface_dispatch (never extracted).
        const l1Graph = await buildAndLoad("luau-w72-l1", {
            "src/Leaf.luau": [
                "local Leaf = {}",
                "function Leaf.bind(x: number): number return x end",
                "function Leaf.encode(x: number): number return x end",
                "return Leaf",
                "",
            ].join("\n"),
            "src/init.luau": [
                "local Leaf = require(script.Leaf)",
                "return table.freeze({",
                "    bindDelta = Leaf.bind,",
                "    encode = Leaf.encode,",
                "})",
                "",
            ].join("\n"),
            "src/Caller.luau": [
                "local Lib = require(script.Parent)",
                "local function run() return Lib.bindDelta(1) + Lib.encode(2) end",
                "return { run = run }",
                "",
            ].join("\n"),
        });
        assert.ok(hasEdge(l1Graph, "src/Caller.luau#run", "src/init.luau#bindDelta", "calls", "extracted"));
        assert.ok(hasEdge(l1Graph, "src/Caller.luau#run", "src/init.luau#encode", "calls", "extracted"));
        assert.ok(hasEdge(l1Graph, "src/Caller.luau#run", "src/Leaf.luau#bind", "calls", "interface_dispatch"));
        assert.ok(hasEdge(l1Graph, "src/Caller.luau#run", "src/Leaf.luau#encode", "calls", "interface_dispatch"));
        assert.ok(
            !hasEdge(l1Graph, "src/Caller.luau#run", "src/Leaf.luau#bind", "calls", "extracted"),
            "1-hop renamed barrel alias must not promote to extracted",
        );
        assert.ok(
            !hasEdge(l1Graph, "src/Caller.luau#run", "src/Leaf.luau#encode", "calls", "extracted"),
            "1-hop direct barrel alias must not promote to extracted",
        );

        // 2. L2: runtime typeof(inst) returns string (not inst type); same-name union type does not pollute self.
        const l2Graph = await buildAndLoad("luau-w72-l2-runtime-typeof", {
            "src/Obj.luau": [
                "local Obj = {}",
                "Obj.__index = Obj",
                "function Obj.new() return setmetatable({}, Obj) end",
                "function Obj:find(k: string) return k end",
                "function Obj:sub(a: number, b: number) return a + b end",
                "return Obj",
                "",
            ].join("\n"),
            "src/Decoy.luau": [
                "local Decoy = {}",
                "Decoy.__index = Decoy",
                "export type Decoy = typeof(setmetatable({} :: { tag: string }, Decoy))",
                "function Decoy:ping() return 'decoy' end",
                "return Decoy",
                "",
            ].join("\n"),
            "src/Host.luau": [
                "local Decoy = require(script.Parent.Decoy)",
                "export type Host = Decoy.Decoy | { tag: string }",
                "local Host = {}",
                "Host.__index = Host",
                "function Host:ping() return 'host' end",
                "function Host:run() return self:ping() end",
                "return Host",
                "",
            ].join("\n"),
            "src/Use.luau": [
                "local Obj = require(script.Parent.Obj)",
                "local function check()",
                "    local inst = Obj.new()",
                "    local t = typeof(inst)",
                '    return t:sub(1, 2), t:find("a")',
                "end",
                "return { check = check }",
                "",
            ].join("\n"),
        });
        assert.ok(hasEdge(l2Graph, "src/Use.luau#check", "src/Obj.luau#new", "calls", "extracted"));
        assert.ok(
            !hasEdge(l2Graph, "src/Use.luau#check", "src/Obj.luau#find"),
            "runtime typeof(inst) must evaluate as string, not Obj instance",
        );
        assert.ok(
            !hasEdge(l2Graph, "src/Use.luau#check", "src/Obj.luau#sub"),
            "runtime typeof(inst) must not leak Obj:sub",
        );
        assert.ok(hasEdge(l2Graph, "src/Host.luau#run", "src/Host.luau#ping", "calls", "extracted"));
        assert.ok(
            !hasEdge(l2Graph, "src/Host.luau#run", "src/Decoy.luau#ping"),
            "same-name union export type must not pollute self with external union branch methods",
        );

        // 3. L3/L4/L6: non-__index operator/weak/proxy metatables, non-returned top-level typed smt, and branch smt.
        const l346Graph = await buildAndLoad("luau-w72-l3-l4-l6", {
            "src/Vec.luau": [
                "local Vec = {}",
                "Vec.__add = function(a, b) return a end",
                "function Vec.new(x: number) return setmetatable({ x = x }, Vec) end",
                "function Vec.fromTable(t) return Vec.new(t.x) end",
                "return Vec",
                "",
            ].join("\n"),
            "src/Proxy.luau": [
                "local Proxy = {}",
                "Proxy.__index = rawget",
                "function Proxy.make() return setmetatable({}, Proxy) end",
                "function Proxy.internalOnly() return 1 end",
                "return Proxy",
                "",
            ].join("\n"),
            "src/Internal.luau": [
                "local Internal = {}",
                "Internal.__index = Internal",
                "function Internal:secret() return 1 end",
                "return Internal",
                "",
            ].join("\n"),
            "src/Types.luau": ["export type Public = { open: (self: Public) -> number }", "return nil", ""].join("\n"),
            "src/MtA.luau": [
                "local MtA = {}",
                "MtA.__index = MtA",
                "function MtA:branchMethod() return 1 end",
                "return MtA",
                "",
            ].join("\n"),
            "src/Use.luau": [
                "local Vec = require(script.Parent.Vec)",
                "local Proxy = require(script.Parent.Proxy)",
                "local Internal = require(script.Parent.Internal)",
                "local Types = require(script.Parent.Types)",
                "local MtA = require(script.Parent.MtA)",
                "local inst: Types.Public = setmetatable({}, Internal)",
                "local function main(flag: boolean)",
                "    local v = Vec.new(1)",
                "    local p = Proxy.make()",
                "    local t = {}",
                "    if flag then setmetatable(t, MtA) end",
                "    return v.fromTable({ x = 2 }), p.internalOnly(), inst:secret(), t:branchMethod()",
                "end",
                "return { main = main }",
                "",
            ].join("\n"),
        });
        assert.ok(hasEdge(l346Graph, "src/Use.luau#main", "src/Vec.luau#new", "calls", "extracted"));
        assert.ok(
            !hasEdge(l346Graph, "src/Use.luau#main", "src/Vec.luau#fromTable"),
            "operator metatable without __index must not expose module functions on instances",
        );
        assert.ok(
            !hasEdge(l346Graph, "src/Use.luau#main", "src/Proxy.luau#internalOnly"),
            "proxy metatable with non-table __index must not fall back to module table",
        );
        assert.ok(
            !hasEdge(l346Graph, "src/Use.luau#main", "src/Internal.luau#secret"),
            "non-returned top-level typed variable initialized via setmetatable must honor declared type",
        );
        assert.ok(
            !hasEdge(l346Graph, "src/Use.luau#main", "src/MtA.luau#branchMethod"),
            "conditional setmetatable inside if-block must not leak metatable outside branch",
        );

        // 4. L7a: expression-position require(spec)(args) & parenthesized (require)(spec)(args) + no startIndex collision.
        const l7aGraph = await buildAndLoad("luau-w72-l7a", {
            "src/Item.luau": [
                "local Item = {}",
                "Item.__index = Item",
                "function Item.new() return setmetatable({}, Item) end",
                "function Item:ping() return 7 end",
                "return Item",
                "",
            ].join("\n"),
            "src/Factory.luau": [
                "local Item = require(script.Parent.Item)",
                "local function make() return Item.new() end",
                "return make",
                "",
            ].join("\n"),
            "src/AnyMod.luau": ["local function secret(x) return x end", "return secret", ""].join("\n"),
            "src/App.luau": [
                "local item = require(script.Parent.Factory)()",
                "local escaped: any = (require)(script.Parent.AnyMod)(1)",
                "local function run() return item:ping(), escaped end",
                "return { item = item, run = run }",
                "",
            ].join("\n"),
        });
        assert.ok(
            hasEdge(l7aGraph, "src/App.luau#run", "src/Item.luau#ping", "calls", "extracted"),
            "require(Factory)() return type must resolve without startIndex collision",
        );
        assert.ok(
            !hasEdge(l7aGraph, "src/App.luau#item", "src/Factory.luau#make"),
            "exported result of require(Factory)() must not reference Factory itself",
        );
        assert.ok(
            !hasEdge(l7aGraph, "src/App.luau", "src/AnyMod.luau#secret"),
            "parenthesized (require)(AnyMod)(1) must not emit false-positive call edge",
        );

        // 5. L7b: functional `return function(arg)` repos must NOT leak files or mutated params onto init.luau.
        const l7bGraph = await buildAndLoad("luau-w72-l7b-functional-repo", {
            "src/init.luau": [
                "local Value = require(script.Value)",
                "local Computed = require(script.Computed)",
                "return table.freeze({ Value = Value, Computed = Computed })",
                "",
            ].join("\n"),
            "src/Value.luau": "return function(scope, initialValue) return { _val = initialValue } end\n",
            "src/Computed.luau": "return function(scope, fn) return { _fn = fn } end\n",
            "src/Internal/cleanup.luau": "return function(task) return task end\n",
            "src/Internal/peek.luau": "return function(target) return target._val end\n",
            "src/Internal/mutate.luau": "return function(state, v) state.dirty = true; state.value = v end\n",
            "src/Internal/doWork.luau": [
                "return function(scope)",
                "    scope:cleanup()",
                "    scope:peek()",
                "    if scope.dirty then return scope.value end",
                "    return scope",
                "end",
                "",
            ].join("\n"),
            "src/Consumer.luau": [
                "local Lib = require(script.Parent)",
                "local function main() return Lib.cleanup(1), Lib.peek(2) end",
                "return { main = main }",
                "",
            ].join("\n"),
        });
        assert.ok(
            !hasEdge(l7bGraph, "src/Internal/doWork.luau#doWork", "src/Internal/cleanup.luau#cleanup"),
            "untyped return-function param must not resolve unrelated return-function files via barrel fallback",
        );
        assert.ok(
            !hasEdge(l7bGraph, "src/Internal/doWork.luau#doWork", "src/Internal/peek.luau#peek"),
            "untyped return-function param must not leak peek.luau via barrel fallback",
        );
        assert.ok(
            !hasEdge(l7bGraph, "src/Internal/doWork.luau#doWork", "src/Internal/mutate.luau#dirty"),
            "mutated parameter fields in unrelated return-function files must not leak via barrel fallback",
        );
        assert.ok(
            !hasEdge(l7bGraph, "src/Consumer.luau#main", "src/Internal/cleanup.luau#cleanup"),
            "init.luau without direct require(spec)(Root) must not merge unrelated return-function files",
        );
        assert.ok(
            !hasEdge(l7bGraph, "src/Consumer.luau#main", "src/Internal/peek.luau#peek"),
            "init.luau without direct require(spec)(Root) must not leak peek.luau",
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
