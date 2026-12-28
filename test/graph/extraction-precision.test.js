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
    const root = mkdtempSync(join(tmpdir(), `plexer-prec-${prefix}-`));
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

function hasEdge(graph, source, target, relation = null) {
    return graph.edges.some(
        (e) => e.source === source && e.target === target && (relation === null || e.relation === relation),
    );
}

afterEach(() => {
    closeSqliteStores();
    while (tempDirs.length) {
        const dir = tempDirs.pop();
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("Python module-level values, TypeVar generics, __all__, decorators, and global", () => {
    test("emits module bindings and resolves non-call cross-file references without leaking stored class fields", async () => {
        const graph = await buildAndLoad("py-values", {
            "pkg/__init__.py": [
                "from .bus import order_created, MAX_RETRIES",
                "from .types import Payload, ItemBox",
                '__all__ = ["order_created", "MAX_RETRIES", "Payload", "ItemBox"]',
                "",
            ].join("\n"),
            "pkg/bus.py": [
                "class Signal:",
                "    def send(self, payload):",
                "        return payload",
                "",
                "class Bus:",
                "    def signal(self, name):",
                "        return Signal()",
                "",
                "bus = Bus()",
                'order_created = bus.signal("order-created")',
                "MAX_RETRIES = 3",
                "_ = 0",
                '__version__ = "1.0.0"',
                "cache = {}",
                "cache = dict()",
                "DEFAULT_STATUS = 'pending'",
                "",
                "class Task:",
                "    def __init__(self):",
                "        self.status = DEFAULT_STATUS",
                "",
            ].join("\n"),
            "pkg/types.py": [
                "from typing import Generic, TypeAlias, TypeVar, Union",
                "",
                "class Order:",
                "    def summarize(self):",
                "        return 'order'",
                "",
                "class Receipt:",
                "    pass",
                "",
                "T = TypeVar('T')",
                "Payload = Union[Order, Receipt]",
                "Callback: TypeAlias = Union[Order, Receipt]",
                "",
                "class ItemBox(Generic[T]):",
                "    def __init__(self, item: T):",
                "        self.item = item",
                "",
                "    def unwrap(self) -> T:",
                "        return self.item",
                "",
            ].join("\n"),
            "pkg/state.py": [
                "class Store:",
                "    def flush(self):",
                "        pass",
                "",
                "active_store = None",
                "",
                "def reset_store():",
                "    global active_store",
                "    active_store = Store()",
                "    return active_store",
                "",
            ].join("\n"),
            "pkg/decorators.py": [
                "def trace(fn):",
                "    return fn",
                "",
                "@trace",
                "def handle_order(box):",
                "    return box",
                "",
            ].join("\n"),
            "pkg/consumer.py": [
                "from pkg import order_created, MAX_RETRIES, Payload, ItemBox",
                "from pkg.bus import Task",
                "from pkg.types import Order, T",
                "from pkg.decorators import handle_order",
                "from pkg.state import active_store, reset_store",
                "",
                "def emit_all(box: ItemBox[Order], task: Task):",
                "    sig = order_created",
                "    sig.send(MAX_RETRIES)",
                "    kind = Payload",
                "    marker = T",
                "    label = box.unwrap().summarize()",
                "    st = task.status",
                "    store = active_store",
                "    reset_store()",
                "    return handle_order((kind, marker, label, st, store))",
                "",
            ].join("\n"),
        });

        const nodeIds = new Set(graph.nodes.map((n) => n.id));
        assert.ok(nodeIds.has("pkg/bus.py#order_created"));
        assert.ok(nodeIds.has("pkg/bus.py#MAX_RETRIES"));
        assert.ok(nodeIds.has("pkg/bus.py#bus"));
        assert.ok(nodeIds.has("pkg/bus.py#cache"));
        assert.ok(!nodeIds.has("pkg/bus.py#_"), "wildcard _ must not emit a node");
        assert.ok(!nodeIds.has("pkg/bus.py#__version__"), "dunder binding must not emit a node");
        assert.equal(
            graph.nodes.filter((n) => n.id === "pkg/bus.py#cache").length,
            1,
            "duplicate module reassignment must emit only one node",
        );

        assert.ok(nodeIds.has("pkg/types.py#T"));
        assert.ok(nodeIds.has("pkg/types.py#Payload"));
        assert.ok(nodeIds.has("pkg/types.py#Callback"));

        // Non-call references resolve to the module bindings.
        assert.ok(hasEdge(graph, "pkg/consumer.py#emit_all", "pkg/bus.py#order_created"));
        assert.ok(hasEdge(graph, "pkg/consumer.py#emit_all", "pkg/bus.py#MAX_RETRIES"));
        assert.ok(hasEdge(graph, "pkg/consumer.py#emit_all", "pkg/types.py#Payload"));
        assert.ok(hasEdge(graph, "pkg/consumer.py#emit_all", "pkg/types.py#T"));
        assert.ok(hasEdge(graph, "pkg/consumer.py#emit_all", "pkg/state.py#active_store"));
        assert.ok(hasEdge(graph, "pkg/consumer.py#emit_all", "pkg/decorators.py#handle_order"));

        // TypeVar generic substitution still works even though T is a symbol node.
        assert.ok(hasEdge(graph, "pkg/consumer.py#emit_all", "pkg/types.py#Order.summarize"));
        // Signal instance type still flows through order_created.send(...).
        assert.ok(hasEdge(graph, "pkg/consumer.py#emit_all", "pkg/bus.py#Signal.send"));
        // Stored untyped class field `task.status` must not falsely link to DEFAULT_STATUS.
        assert.ok(!hasEdge(graph, "pkg/consumer.py#emit_all", "pkg/bus.py#DEFAULT_STATUS"));
        // Decorator edge and global reassignment keep active_store linked cleanly.
        assert.ok(hasEdge(graph, "pkg/decorators.py#handle_order", "pkg/decorators.py#trace"));
        assert.ok(hasEdge(graph, "pkg/state.py#reset_store", "pkg/state.py#active_store"));
    });
});

describe("TypeScript/JavaScript and Rust general extraction and type flow", () => {
    test("TS/JS handles barrel star/namespace re-exports, separate destructured exports, CJS values, wrapped arrows, and curried/IIFE inference", async () => {
        const graph = await buildAndLoad("ts-js-general", {
            "src/leaf.ts": [
                "export class Request {",
                "    read(): string { return 'ok'; }",
                "}",
                "export const helper = (r: Request) => r.read();",
                "export const VERSION = '2.0';",
                "",
            ].join("\n"),
            "src/barrel.ts": ['export * from "./leaf";', 'import * as ns from "./leaf";', "export { ns };", ""].join(
                "\n",
            ),
            "src/values.ts": [
                'import type { Request } from "./leaf";',
                "type Handler = (req: Request) => string;",
                "type Curried = (prefix: string) => Handler;",
                "",
                "function makePair() { return { alpha: 1, beta: 2, hidden: 3 }; }",
                "const { alpha, beta, hidden } = makePair();",
                "export { alpha, beta };",
                "",
                "export const wrappedFn = ((req: Request) => req.read()) as Handler;",
                "export const curried: Curried = (_prefix) => (req) => req.read();",
                "export const fromIife: Handler = ((tag: string) => {",
                "    return (req) => tag + req.read();",
                '})("v1");',
                "",
                "const singleton = { ready: true };",
                "export default (singleton satisfies { ready: boolean });",
                "",
            ].join("\n"),
            "src/cjs.js": [
                "function createClient() { return { ping() {} }; }",
                "exports.client = createClient();",
                "",
            ].join("\n"),
            "src/app.ts": [
                'import { helper, ns, VERSION } from "./barrel";',
                'import defaultSingleton, { alpha, wrappedFn, curried, fromIife } from "./values";',
                'import { client } from "./cjs.js";',
                'import { Request } from "./leaf";',
                "",
                "export function run() {",
                "    const req = new Request();",
                "    return [helper(req), ns.helper(req), VERSION, alpha, wrappedFn(req), curried('a')(req), fromIife(req), defaultSingleton, client];",
                "}",
                "",
            ].join("\n"),
        });

        const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
        assert.ok(nodeById.get("src/values.ts#alpha")?.exported);
        assert.ok(nodeById.get("src/values.ts#beta")?.exported);
        assert.ok(!nodeById.has("src/values.ts#hidden"), "unexported destructured binding must not emit");
        assert.equal(nodeById.get("src/values.ts#wrappedFn")?.kind, "function");
        assert.ok(nodeById.get("src/values.ts#singleton")?.exported);
        assert.ok(nodeById.get("src/cjs.js#client")?.exported);

        // Curried arrow and IIFE both infer `req: Request` and resolve `req.read()`.
        assert.ok(hasEdge(graph, "src/values.ts#curried", "src/leaf.ts#Request.read"));
        assert.ok(hasEdge(graph, "src/values.ts#fromIife", "src/leaf.ts#Request.read"));
        assert.ok(hasEdge(graph, "src/values.ts#wrappedFn", "src/leaf.ts#Request.read"));

        // Barrel star/namespace re-exports and value exports resolve from app.ts.
        assert.ok(hasEdge(graph, "src/app.ts#run", "src/leaf.ts#helper"));
        assert.ok(hasEdge(graph, "src/app.ts#run", "src/leaf.ts#VERSION"));
        assert.ok(hasEdge(graph, "src/app.ts#run", "src/values.ts#alpha"));
        assert.ok(hasEdge(graph, "src/app.ts#run", "src/values.ts#singleton"));
        assert.ok(hasEdge(graph, "src/app.ts#run", "src/cjs.js#client"));
    });

    test("Rust resolves generic enum patterns, AsRef/RefCell unwrapping, iterator closures, use globs, and macros", async () => {
        const graph = await buildAndLoad("rust-general", {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/model.rs": [
                "pub struct Item;",
                "impl Item {",
                "    pub fn inspect_item(&self) -> bool { true }",
                "    pub fn process(&self) {}",
                "}",
                "pub enum Outcome<T> {",
                "    Ready(T),",
                "    Wrapped { payload: T },",
                "}",
                "#[macro_export]",
                "macro_rules! notify_item {",
                "    ($x:expr) => { $x };",
                "}",
                "",
            ].join("\n"),
            "src/prelude.rs": ["pub use crate::model::{Item, Outcome};", ""].join("\n"),
            "src/lib.rs": [
                "pub mod model;",
                "pub mod prelude;",
                "use std::cell::RefCell;",
                "use crate::prelude::*;",
                "",
                "pub fn handle_outcome(out: Outcome<Item>) {",
                "    match out {",
                "        Outcome::Ready(item) => item.process(),",
                "        Outcome::Wrapped { payload } => payload.process(),",
                "    }",
                "}",
                "",
                "pub fn handle_combinators<A: AsRef<Item>>(items: Vec<Item>, wrapper: A, cell: &mut RefCell<Item>) {",
                "    let _ = items.iter().filter(|x| x.inspect_item()).take_while(|y| y.inspect_item()).count();",
                "    wrapper.as_ref().process();",
                "    cell.get_mut().process();",
                "    let _ = notify_item!(1);",
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/lib.rs#handle_outcome", "src/model.rs#Item.process"));
        assert.ok(hasEdge(graph, "src/lib.rs#handle_combinators", "src/model.rs#Item.inspect_item"));
        assert.ok(hasEdge(graph, "src/lib.rs#handle_combinators", "src/model.rs#Item.process"));
        assert.ok(hasEdge(graph, "src/lib.rs#handle_combinators", "src/model.rs#notify_item"));
    });
});

describe("Luau @self mounts, fallback precision, returned module tables and constants", () => {
    test("isolates secondary Rojo projects from @self, downgrades unverified fallbacks, and wires returned tables/functions", async () => {
        const graph = await buildAndLoad("luau-precision", {
            "default.project.json": JSON.stringify({
                name: "DemoLib",
                tree: {
                    $className: "DataModel",
                    ReplicatedStorage: {
                        DemoLib: { $path: "src" },
                    },
                },
            }),
            "alt.project.json": JSON.stringify({
                name: "AltPackage",
                tree: {
                    $path: "src/alt",
                },
            }),
            "src/Types.luau": ["export type Entry = { id: number }", "return {}", ""].join("\n"),
            "src/Store.luau": [
                "local Store = {}",
                "Store.MAX_ITEMS = 64",
                "function Store.create()",
                "    return { items = {} }",
                "end",
                "return Store",
                "",
            ].join("\n"),
            "src/Formatter.luau": [
                "local function formatEntry(id: number): string",
                "    return tostring(id)",
                "end",
                "return formatEntry",
                "",
            ].join("\n"),
            "src/PrivateHelper.luau": [
                "local Private = {}",
                "function Private:hiddenComputeValue()",
                "    return 1",
                "end",
                "local M = {}",
                "function M:publicComputeValue()",
                "    return Private:hiddenComputeValue()",
                "end",
                "function M:ambiguousComputeValue()",
                "    return 2",
                "end",
                "return M",
                "",
            ].join("\n"),
            "src/SecondHelper.luau": [
                "local S = {}",
                "function S:ambiguousComputeValue()",
                "    return 3",
                "end",
                "return S",
                "",
            ].join("\n"),
            "src/alt/init.luau": [
                'local Codec = require("@self/Codec")',
                "local Alt = {}",
                "function Alt.encode(v)",
                "    return Codec.pack(v)",
                "end",
                "return Alt",
                "",
            ].join("\n"),
            "src/alt/Codec.luau": ["local Codec = {}", "function Codec.pack(v) return v end", "return Codec", ""].join(
                "\n",
            ),
            "src/init.luau": [
                'local Types = require("@self/Types")',
                'local Store = require("@self/Store")',
                'local formatEntry = require("@self/Formatter")',
                "export type Entry = Types.Entry",
                "local Demo = {}",
                "function Demo.run(id: number)",
                "    local s = Store.create()",
                "    local cap = Store.MAX_ITEMS",
                "    return formatEntry(id), s, cap, Store",
                "end",
                "function Demo.unimportedCalls(obj)",
                "    obj:publicComputeValue()",
                "    obj:ambiguousComputeValue()",
                "    obj:hiddenComputeValue()",
                "    obj:testOnlyHelper()",
                "end",
                "return Demo",
                "",
            ].join("\n"),
            "tests/store.spec.luau": [
                "local Spec = {}",
                "function Spec:testOnlyHelper()",
                "    return true",
                "end",
                "return Spec",
                "",
            ].join("\n"),
        });

        const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
        assert.ok(nodeById.get("src/Store.luau#Store")?.exported, "returned table should emit exported variable");
        assert.ok(
            nodeById.get("src/Store.luau#MAX_ITEMS")?.exported,
            "uppercase module constant should emit exported constant",
        );
        assert.ok(
            nodeById.get("src/Formatter.luau#formatEntry")?.exported,
            "returned local function should be exported",
        );

        // `@self/Codec` in src/alt/init.luau must resolve to src/alt/Codec.luau, never hijacked by alt.project.json.
        assert.ok(hasEdge(graph, "src/alt/init.luau", "src/alt/Codec.luau", "imports"));
        assert.ok(hasEdge(graph, "src/alt/init.luau#encode", "src/alt/Codec.luau#pack"));

        // Returned table, constant, and returned local function references resolve from src/init.luau.
        assert.ok(hasEdge(graph, "src/init.luau#run", "src/Store.luau#create"));
        assert.ok(hasEdge(graph, "src/init.luau#run", "src/Store.luau#MAX_ITEMS", "references"));
        assert.ok(hasEdge(graph, "src/init.luau#run", "src/Store.luau#Store", "references"));
        assert.ok(hasEdge(graph, "src/init.luau#run", "src/Formatter.luau#formatEntry", "calls"));

        // Type re-export emits type reference from Entry to Types.Entry, not a runtime table reference to Types.
        assert.ok(hasEdge(graph, "src/init.luau#Entry", "src/Types.luau#Entry", "references"));
        assert.ok(!hasEdge(graph, "src/init.luau", "src/Types.luau#Types", "references"));

        // Unique exported colon method resolves as inferred; ambiguous, non-exported, and prod->test fallbacks are blocked.
        const uniquePub = graph.edges.find(
            (e) =>
                e.source === "src/init.luau#unimportedCalls" &&
                e.target === "src/PrivateHelper.luau#publicComputeValue",
        );
        assert.ok(uniquePub, "unique exported unimported colon method may resolve as inferred");
        assert.equal(uniquePub.confidence, "inferred");
        assert.ok(
            !hasEdge(graph, "src/init.luau#unimportedCalls", "src/PrivateHelper.luau#ambiguousComputeValue"),
            "ambiguous unimported fallback must not emit",
        );
        assert.ok(
            !hasEdge(graph, "src/init.luau#unimportedCalls", "src/PrivateHelper.luau#Private.hiddenComputeValue"),
            "non-exported unimported fallback must not emit",
        );
        assert.ok(
            !hasEdge(graph, "src/init.luau#unimportedCalls", "tests/store.spec.luau#testOnlyHelper"),
            "prod file must not fallback to test-file method",
        );
    });
});

describe("reStructuredText (.rst) prose, inline literal, directive, and Sphinx role links", () => {
    test("extracts env vars, CLI flags, routes, symbols, Sphinx roles/directives, and code blocks with precision guards", async () => {
        const graph = await buildAndLoad("rst-links", {
            "src/pkg/__init__.py": ["from .service import Service, create_service", ""].join("\n"),
            "src/pkg/service.py": [
                "import os",
                "DEFAULT_TIMEOUT = 30",
                "class Service:",
                "    def dispatch_event(self, item):",
                '        key = os.environ.get("APP_SECRET_KEY")',
                "        return (key, item)",
                "",
                "def create_service():",
                "    return Service()",
                "",
            ].join("\n"),
            "src/pkg/cli.py": [
                "import argparse",
                "parser = argparse.ArgumentParser()",
                'parser.add_argument("--custom-flag", action="store_true")',
                'parser.add_argument("--dry-run", action="store_true")',
                "",
            ].join("\n"),
            "src/pkg/routes.py": [
                "def register(app):",
                '    @app.route("/items")',
                "    def list_items():",
                "        return []",
                '    @app.route("/api/v1/items/<int:item_id>")',
                "    def get_item(item_id):",
                "        return item_id",
                "",
            ].join("\n"),
            "tests/test_service.py": [
                "class Namespace:",
                "    pass",
                "def helper_only_in_tests():",
                "    return True",
                "",
            ].join("\n"),
            "docs/other.rst": "Other\n=====\n\nDetails.\n",
            "docs/guide.rst": [
                ".. currentmodule:: pkg.service",
                "",
                "Service Guide",
                "=============",
                "",
                "See :doc:`other` and :doc:`missing_page`.",
                "",
                "Inline literals: set ``APP_SECRET_KEY``, pass ``--custom-flag``, call ``/items`` or ``/api/v1/items/<int:id>``,",
                "inspect ``src/pkg/service.py``, and invoke ``create_service()`` or ``Service.dispatch_event``.",
                "",
                "Sphinx roles: :envvar:`APP_SECRET_KEY`, :option:`flag <--dry-run>`, :mod:`pkg.service`,",
                ":data:`DEFAULT_TIMEOUT`, :func:`~pkg.service.create_service`, :class:`Service`, :meth:`~pkg.service.Service.dispatch_event`.",
                "",
                "External refs must not match local symbols: :meth:`dict.update`, :class:`thirdparty.base.Namespace`,",
                "nor prose paths ``example/missing.py`` or test helper ``helper_only_in_tests()``.",
                "",
                ".. py:data:: DEFAULT_TIMEOUT",
                ".. option:: --dry-run",
                ".. autoclass:: Service",
                "   .. automethod:: dispatch_event",
                "",
                ".. code-block:: bash",
                "",
                "   $ tool --custom-flag",
                "",
                "Example usage::",
                "",
                "   from pkg.service import create_service",
                "   helper_only_in_tests()",
                "",
            ].join("\n"),
        });

        const docEdges = graph.edges.filter((e) => e.source === "docs/guide.rst" && e.relation === "doc_link");
        const targets = new Set(docEdges.map((e) => e.target));

        // Valid doc, file, env, CLI flag, route, and symbol links extracted.
        assert.ok(targets.has("docs/other.rst"), "expected :doc:`other` link");
        assert.ok(targets.has("src/pkg/service.py"), "expected path/env/module link to service.py");
        assert.ok(targets.has("src/pkg/cli.py"), "expected CLI flag link to cli.py");
        assert.ok(targets.has("src/pkg/routes.py"), "expected single/param route link to routes.py");
        assert.ok(targets.has("src/pkg/service.py#DEFAULT_TIMEOUT"), "expected :data:/directive link");
        assert.ok(targets.has("src/pkg/service.py#create_service"), "expected :func:/inline link");
        assert.ok(targets.has("src/pkg/service.py#Service"), "expected :class:/directive link");
        assert.ok(targets.has("src/pkg/service.py#Service.dispatch_event"), "expected :meth:/nested directive link");

        // Existing broken :doc: detection remains active.
        const brokenMissing = docEdges.find(
            (e) => e.target === "docs/missing_page.rst" || e.target === "docs/missing_page",
        );
        assert.ok(brokenMissing?.broken, "missing :doc: target must still be flagged broken");

        // False-positive guards: external roles, test-only symbols, and example prose paths stay clean.
        assert.ok(!targets.has("tests/test_service.py#Namespace"), "external role must not link to test symbol");
        assert.ok(
            !targets.has("tests/test_service.py#helper_only_in_tests"),
            "non-test doc must not link to test symbol",
        );
        assert.ok(
            !docEdges.some((e) => e.broken && e.target.includes("example/missing.py")),
            "example prose path in inline literal must not emit broken link",
        );
    });
});
