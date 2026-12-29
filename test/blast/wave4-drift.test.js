import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { describeBreak, findBreaks } from "../../src/blast/breaks.js";
import { findTextContractDrift } from "../../src/blast/linked/text-drift.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammars } from "../../src/graph/grammars.js";

const dirs = [];

async function makeRepo(files) {
    const root = mkdtempSync(join(tmpdir(), "plexer-w4-drift-"));
    dirs.push(root);
    for (const [rel, text] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, text);
    }
    await warmGrammars(Object.keys(files));
    await buildGraph(root, { quiet: true });
    return root;
}

async function breaksIn(files, editedFile, afterText, options = {}) {
    const beforeText = files[editedFile];
    const root = await makeRepo(files);
    writeFileSync(join(root, editedFile), afterText);
    if (options.rebuildIndex) await buildGraph(root, { quiet: true });
    return findBreaks(root, editedFile, beforeText, afterText, options).map(describeBreak);
}

after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("Wave 4 Drift Engine: Python sound detectors", () => {
    test("identity-typed decorator (def dec(f: F) -> F) unwraps parameters and bare @decorator acts as 1-arg call", async () => {
        const before = [
            "import typing as t",
            'F = t.TypeVar("F", bound=t.Callable[..., t.Any])',
            "def passthrough(f: F) -> F:",
            "    return f",
            "class App:",
            "    @passthrough",
            "    def before_request(self, f: t.Callable[[], None]) -> t.Callable[[], None]:",
            "        return f",
            "    @passthrough",
            "    def route(self, rule: str) -> t.Callable[[t.Callable], t.Callable]:",
            "        return lambda fn: fn",
            "",
        ].join("\n");
        const caller = [
            "from app import App",
            "app = App()",
            "@app.before_request",
            "def setup():",
            "    pass",
            '@app.route("/")',
            "def index():",
            "    return 'ok'",
            "",
        ].join("\n");

        const dropBreaks = await breaksIn(
            { "app.py": before, "use.py": caller },
            "app.py",
            before.replace("def before_request(self, f: t.Callable[[], None])", "def before_request(self)"),
        );
        assert.ok(
            dropBreaks.some((b) => /before_request takes no arguments -> use\.py:L3/.test(b)),
            `expected bare decorator arity break, got: ${JSON.stringify(dropBreaks)}`,
        );

        const retBreaks = await breaksIn(
            { "app.py": before, "use.py": caller },
            "app.py",
            before.replace("-> t.Callable[[t.Callable], t.Callable]:", "-> complex:"),
        );
        assert.ok(
            retBreaks.some((b) => /route returns complex/.test(b) && b.includes("use.py:L6")),
            `expected decorator return break, got: ${JSON.stringify(retBreaks)}`,
        );

        // Soundness guard: widening return type to Callable | TypeVar must emit 0 false alarms.
        const unionSafe = await breaksIn(
            { "app.py": before, "use.py": caller },
            "app.py",
            before.replace("-> t.Callable[[t.Callable], t.Callable]:", "-> t.Callable[[t.Callable], t.Callable] | F:"),
        );
        assert.deepEqual(unionSafe, []);
    });

    test("Python **kwargs ends positional params, dict subclass rename breaks, __getattr__ removal breaks, and None field narrowing breaks", async () => {
        const before = [
            "import typing as t",
            "class Config(dict):",
            "    mode: t.Optional[str] = None",
            "    def get_namespace(self, prefix: str) -> dict:",
            "        return {}",
            "    def load(self, fp: str, **kwargs: t.Any) -> dict:",
            "        return {}",
            "",
        ].join("\n");
        const caller = [
            "from cfg import Config",
            "c = Config()",
            'c.get_namespace("APP_")',
            'c.load("a.json")',
            'c.mode = "prod"',
            "",
        ].join("\n");

        const renameBreaks = await breaksIn(
            { "cfg.py": before, "use.py": caller },
            "cfg.py",
            before.replace("def get_namespace(", "def get_ns("),
        );
        assert.ok(
            renameBreaks.some((b) => /Config\.get_namespace is gone -> use\.py:L3/.test(b)),
            `expected dict subclass method rename break, got: ${JSON.stringify(renameBreaks)}`,
        );

        const kwReorderBreaks = await breaksIn(
            { "cfg.py": before, "use.py": caller },
            "cfg.py",
            before.replace("def load(self, fp: str, **kwargs: t.Any)", "def load(self, **kwargs: t.Any, fp: str)"),
        );
        assert.ok(
            kwReorderBreaks.some((b) => /Config\.load takes no arguments -> use\.py:L4/.test(b)),
            `expected **kwargs reorder break, got: ${JSON.stringify(kwReorderBreaks)}`,
        );

        const noneFieldBreaks = await breaksIn(
            { "cfg.py": before, "use.py": caller },
            "cfg.py",
            before.replace("mode: t.Optional[str] = None", "mode: None = None"),
        );
        assert.ok(
            noneFieldBreaks.some((b) => /Config\.mode is None now -> use\.py:L5/.test(b)),
            `expected None field narrowing break, got: ${JSON.stringify(noneFieldBreaks)}`,
        );

        // Removing module-level __getattr__ breaks dynamic imports of non-static names.
        const dynBreaks = await breaksIn(
            {
                "pkg/__init__.py": "def __getattr__(name):\n    return name\n",
                "use.py": "from pkg import Legacy\nx = Legacy\n",
            },
            "pkg/__init__.py",
            "VALUE = 1\n",
        );
        assert.ok(
            dynBreaks.some((b) => /Legacy is gone -> use\.py:L1/.test(b)),
            `expected removed __getattr__ break, got: ${JSON.stringify(dynBreaks)}`,
        );
    });

    test("text-drift does not suppress sole-consumer removal on pre-existing unresolved relative imports", async () => {
        const root = await makeRepo({
            "src/pkg/app.py": 'default_config = {\n    "OLD_JSON_OPT": None,\n}\n',
            "src/pkg/sub/prov.py": [
                "from ..missing_stub import Something",
                "def run(app):",
                '    return app.config["OLD_JSON_OPT"]',
                "",
            ].join("\n"),
            "docs/config.rst": ".. py:data:: OLD_JSON_OPT\n",
        });
        const before = [
            "from ..missing_stub import Something",
            "def run(app):",
            '    return app.config["OLD_JSON_OPT"]',
            "",
        ].join("\n");
        const after = ["from ..missing_stub import Something", "def run(app):", "    return None", ""].join("\n");
        const hits = findTextContractDrift(root, { file: "src/pkg/sub/prov.py", beforeText: before, afterText: after });
        assert.ok(
            hits.some((h) => h.path === "src/pkg/app.py" && h.ref === "OLD_JSON_OPT"),
            `expected app.py drift, got: ${JSON.stringify(hits)}`,
        );
        assert.ok(
            hits.some((h) => h.path === "docs/config.rst" && h.ref === "OLD_JSON_OPT"),
            `expected config.rst drift, got: ${JSON.stringify(hits)}`,
        );
    });
});

describe("Wave 4 Drift Engine: Rust sound detectors", () => {
    test("Self resolution, tuple let + Type::Variant, self.field.clone(), tail return, and aliased extern crate removal", async () => {
        const cargo = '[package]\nname = "demo"\n';
        const libBefore = ["extern crate real_chan as chan;", "pub mod api;", "pub mod use_mod;", ""].join("\n");
        const apiBefore = [
            "pub enum Match { None, Hit }",
            "impl Match {",
            "    pub fn or(self, other: Self) -> Self { self }",
            "}",
            "pub struct Builder;",
            "impl Builder {",
            "    pub fn pre(&mut self, cmd: Option<String>) -> &mut Self { self }",
            "}",
            "pub struct Core;",
            "impl Core {",
            "    pub fn matched(&mut self) -> Result<bool, ()> { Ok(true) }",
            "}",
            "",
        ].join("\n");
        const useMod = [
            "use chan::Sender;",
            "use crate::api::{Builder, Core, Match};",
            "struct Args { pre: Option<String> }",
            "impl Args {",
            "    fn run(&self, b: &mut Builder, c: &mut Core) -> Result<bool, ()> {",
            "        let (mut a, mut m) = (Match::None, Match::None);",
            "        let _ = a.or(m);",
            "        b.pre(self.pre.clone());",
            "        c.matched()",
            "    }",
            "}",
            "",
        ].join("\n");

        const selfBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": libBefore, "src/api.rs": apiBefore, "src/use_mod.rs": useMod },
            "src/api.rs",
            apiBefore.replace("other: Self", "other: std::net::Ipv6Addr"),
        );
        assert.ok(
            selfBreaks.some((b) => /Match\.or takes std::net::Ipv6Addr/.test(b) && b.includes("src/use_mod.rs:L7")),
            `expected Self param retype break, got: ${JSON.stringify(selfBreaks)}`,
        );

        const cloneBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": libBefore, "src/api.rs": apiBefore, "src/use_mod.rs": useMod },
            "src/api.rs",
            apiBefore.replace("cmd: Option<String>", "cmd: std::net::Ipv6Addr"),
        );
        assert.ok(
            cloneBreaks.some((b) => /Builder\.pre takes std::net::Ipv6Addr/.test(b) && b.includes("src/use_mod.rs:L8")),
            `expected self.field.clone() retype break, got: ${JSON.stringify(cloneBreaks)}`,
        );

        const tailBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": libBefore, "src/api.rs": apiBefore, "src/use_mod.rs": useMod },
            "src/api.rs",
            apiBefore.replace("-> Result<bool, ()>", "-> std::net::Ipv6Addr"),
        );
        assert.ok(
            tailBreaks.some(
                (b) => /Core\.matched returns std::net::Ipv6Addr/.test(b) && b.includes("src/use_mod.rs:L9"),
            ),
            `expected implicit tail return break, got: ${JSON.stringify(tailBreaks)}`,
        );

        const externBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": libBefore, "src/api.rs": apiBefore, "src/use_mod.rs": useMod },
            "src/lib.rs",
            "pub mod api;\npub mod use_mod;\n",
        );
        assert.ok(
            externBreaks.some((b) => /chan is gone -> src\/use_mod\.rs:L1/.test(b)),
            `expected removed aliased extern crate break, got: ${JSON.stringify(externBreaks)}`,
        );
    });
});

describe("Wave 4 Drift Engine: Luau sound detectors", () => {
    test("aliased barrel re-export, local function_call return use, multi-return tuple arity, and 1-hop container field iteration", async () => {
        const modBefore = [
            "export type Item = { id: number, name: string }",
            "export type Plan = { items: { Item } }",
            "local M = {}",
            "function M.bind(codec: number, compiled: string?): number",
            "\treturn codec",
            "end",
            "function M.attach(): { Disconnect: () -> () }",
            "\treturn { Disconnect = function() end }",
            "end",
            "function M.plan(): Plan",
            "\treturn { items = {} }",
            "end",
            "return M",
            "",
        ].join("\n");
        const barrel = [
            'local M = require("./mod")',
            "return {",
            "\tbindAlias = M.bind,",
            "\tattach = M.attach,",
            "\tplan = M.plan,",
            "}",
            "",
        ].join("\n");
        const caller = [
            'local Api = require("./init")',
            'local M = require("./mod")',
            'local x = Api.bindAlias(1, "ok")',
            "local conn = Api.attach()",
            "conn.Disconnect()",
            "local p = M.plan()",
            "for _, it in p.items do",
            "\tlocal _ = it.id",
            "end",
            "return x",
            "",
        ].join("\n");

        const reorderBreaks = await breaksIn(
            { "src/mod.luau": modBefore, "src/init.luau": barrel, "src/use.luau": caller },
            "src/mod.luau",
            modBefore.replace("M.bind(codec: number, compiled: string?)", "M.bind(compiled: string?, codec: number)"),
        );
        assert.ok(
            reorderBreaks.some((b) => /bind takes `compiled` where it took `codec` -> src\/use\.luau:L3/.test(b)),
            `expected aliased barrel reorder break, got: ${JSON.stringify(reorderBreaks)}`,
        );

        const retBreaks = await breaksIn(
            { "src/mod.luau": modBefore, "src/init.luau": barrel, "src/use.luau": caller },
            "src/mod.luau",
            modBefore.replace("M.attach(): { Disconnect: () -> () }", "M.attach(): thread"),
        );
        assert.ok(
            retBreaks.some((b) => /attach returns thread/.test(b) && b.includes("src/use.luau:L4")),
            `expected local function_call return break, got: ${JSON.stringify(retBreaks)}`,
        );

        const fieldBreaks = await breaksIn(
            { "src/mod.luau": modBefore, "src/init.luau": barrel, "src/use.luau": caller },
            "src/mod.luau",
            modBefore.replace("id: number", "idRenamed: number"),
        );
        assert.ok(
            fieldBreaks.some((b) => /Item\.id is gone -> src\/use\.luau:L8/.test(b)),
            `expected 1-hop container field break, got: ${JSON.stringify(fieldBreaks)}`,
        );

        // Default-returned function module shrinking multi-return tuple `(string, number, number)` -> `thread`
        const genBefore = [
            "local function generate(x: number): (string, number, number)",
            '\treturn "", x, x',
            "end",
            "return generate",
            "",
        ].join("\n");
        const genUse = ['local gen = require("./gen")', "local a, b, c = gen(1)", "return a, b, c", ""].join("\n");
        const tupleBreaks = await breaksIn(
            { "src/gen.luau": genBefore, "src/use.luau": genUse },
            "src/gen.luau",
            genBefore.replace(": (string, number, number)", ": thread"),
        );
        assert.ok(
            tupleBreaks.some((b) => /generate returns thread/.test(b) && b.includes("src/use.luau:L2")),
            `expected multi-return tuple arity break, got: ${JSON.stringify(tupleBreaks)}`,
        );
    });
});

describe("Wave 4 Drift Engine: TypeScript sound detectors", () => {
    test("tuple shrink, deleted constructor, generic arity, Omit key, non-null field, and nullable local/Record", async () => {
        const apiBefore = [
            "export const pair = (): [string, number, boolean] => ['a', 1, true];",
            "export class Box { constructor(x?: string) {} }",
            "export type Wrapper<T> = { value: T };",
            "type Data = { text: string; json: unknown };",
            "export type DataCache = Partial<Data>;",
            "export class Req {",
            "  cache: DataCache = {};",
            "  queries(key: string): string[] | undefined;",
            "  queries(): Record<string, string[]>;",
            "  queries(key?: string) { return key ? [] : {}; }",
            "}",
            "export type Ref<T> = { current: T | null };",
            "export interface Server { requestIP?: (req: string) => { address: string }; }",
            "export const getServer = (): Server => ({});",
            "",
        ].join("\n");
        const caller = [
            'import { Box, Req, getServer, pair } from "./api";',
            'import type { Ref, Wrapper } from "./api";',
            "export function run(req: Req, ref: Ref<string>, w: Wrapper<number>) {",
            "  const [a, b, c] = pair();",
            '  const box = new Box("hi");',
            "  req.cache.json = 1;",
            "  const { q } = req.queries();",
            "  const first = q[0];",
            "  ref.current = null;",
            "  const server = getServer();",
            '  const info = server.requestIP("x");',
            "  return [a, b, c, box, first, info.address, w];",
            "}",
            "",
        ].join("\n");

        const tupleB = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace("[string, number, boolean]", "[string, number]"),
        );
        assert.ok(tupleB.some((b) => /pair returns \[string, number\]/.test(b) && b.includes("src/use.ts:L4")));

        const ctorB = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace("constructor(x?: string) {}", ""),
        );
        assert.ok(ctorB.some((b) => /Box\.constructor takes no arguments -> src\/use\.ts:L5/.test(b)));

        const genB = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace("export type Wrapper<T>", "export type Wrapper<T, U>"),
        );
        assert.ok(genB.some((b) => /Wrapper needs 2 type arguments, not 1 -> src\/use\.ts:L3/.test(b)));

        const omitB = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace("Partial<Data>", "Partial<Omit<Data, 'json'>>"),
        );
        assert.ok(omitB.some((b) => /DataCache\.json is gone -> src\/use\.ts:L6/.test(b)));

        const recB = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace(
                "queries(): Record<string, string[]>;",
                "queries(): Record<string, string[] | undefined>;",
            ),
        );
        assert.ok(
            recB.some(
                (b) =>
                    /Req\.queries returns Record<string, string\[\] \| undefined>/.test(b) &&
                    b.includes("src/use.ts:L7"),
            ),
        );

        const refB = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace("current: T | null", "current: T"),
        );
        assert.ok(refB.some((b) => /Ref\.current no longer accepts null -> src\/use\.ts:L9/.test(b)));

        const srvB = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace("{ address: string }", "{ address: string } | null"),
        );
        assert.ok(srvB.some((b) => /Server\.requestIP may return/.test(b) && b.includes("src/use.ts:L11")));

        // Null-guard soundness: guarded `if (!info) return;` must emit 0 false alarms.
        const guardedCaller = caller.replace(
            "  return [a, b, c, box, first, info.address, w];",
            "  if (!info) return [];\n  return [a, b, c, box, first, info.address, w];",
        );
        const guardedB = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": guardedCaller },
            "src/api.ts",
            apiBefore.replace("{ address: string }", "{ address: string } | null"),
        );
        assert.deepEqual(guardedB, []);
    });

    test("contextual arrow/Object.entries types, overload removal, typed var callback assign, interface reorder, and class async field", async () => {
        const apiBefore = [
            "export const norm = (k: string): string => k;",
            "export type StringFn = (x: string) => boolean;",
            "type Compare = { (a: string, fn?: StringFn): boolean; (a: string | boolean, fn?: Function): boolean };",
            "export const cmp: Compare = (a, fn?: Function) => Boolean(a && fn);",
            "export const kf = (s: string, ...vals: number[]): string => s;",
            "export interface Fs { mkdir(path: string, opts: { recursive: boolean }): void }",
            "export interface Router { match(p: string): number }",
            "export function match(p: string): number { return p.length; }",
            "",
        ].join("\n");
        const caller = [
            'import { cmp, kf, match, norm } from "./api";',
            'import type { Fs, Router } from "./api";',
            "interface KfType { (s: string, ...vals: number[]): string }",
            "export function use(opts: { fn?: Function }, props: Record<string, number>) {",
            "  const f: (k: string) => string = (k) => norm(k);",
            "  for (const [k] of Object.entries(props)) { norm(k); }",
            "  cmp(true);",
            '  cmp("x", opts.fn);',
            "  const localKf: KfType = kf;",
            "  const fs: Fs = { mkdir: (path, opts) => { console.log(path, opts); } };",
            "  return [f, localKf, fs];",
            "}",
            "export class MyRouter implements Router { match = match; }",
            "",
        ].join("\n");

        const normB = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace("(k: string)", "(k: symbol)"),
        );
        assert.ok(
            normB.some(
                (b) => /norm takes symbol/.test(b) && b.includes("src/use.ts:L5") && b.includes("src/use.ts:L6"),
            ),
        );

        const cmpB = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore
                .replace(
                    "type Compare = { (a: string, fn?: StringFn): boolean; (a: string | boolean, fn?: Function): boolean };\n",
                    "",
                )
                .replace(
                    "export const cmp: Compare = (a, fn?: Function)",
                    "export const cmp = (a: string, fn?: StringFn)",
                ),
        );
        assert.ok(cmpB.some((b) => /cmp takes string for `a`/.test(b) && b.includes("src/use.ts:L7")));
        assert.ok(cmpB.some((b) => /cmp takes StringFn for `fn`, not Function/.test(b) && b.includes("src/use.ts:L8")));

        const kfB = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace("...vals: number[]", "vals: number[]"),
        );
        assert.ok(kfB.some((b) => /kf needs 2 arguments, not 1 -> src\/use\.ts:L9/.test(b)));

        const fsB = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace(
                "mkdir(path: string, opts: { recursive: boolean })",
                "mkdir(opts: { recursive: boolean }, path: string)",
            ),
        );
        assert.ok(fsB.some((b) => /Fs\.mkdir takes `opts` where it took `path` -> src\/use\.ts:L10/.test(b)));

        const asyncB = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace(
                "export function match(p: string): number",
                "export async function match(p: string): Promise<number>",
            ),
        );
        assert.ok(asyncB.some((b) => /match has to be awaited -> src\/use\.ts:L13/.test(b)));
    });
});
