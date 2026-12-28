import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { describeBreak, findBreaks, formatBreaks } from "../../src/blast/breaks.js";
import { findTextContractDrift } from "../../src/blast/linked/text-drift.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammars } from "../../src/graph/grammars.js";

const dirs = [];

async function makeRepo(files) {
    const root = mkdtempSync(join(tmpdir(), "plexer-drift-opt-"));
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

describe("1. ADDS_NAMES holder-scoped suppression (shell-edit multi-hunk parity)", () => {
    test("Luau: local array/table index write does not silence removed module export", async () => {
        const before = [
            "local M = {}",
            "function M.keep(x: number): number",
            "\treturn x + 1",
            "end",
            "function M.oldFn(x: number): number",
            "\treturn x * 2",
            "end",
            "return M",
            "",
        ].join("\n");
        const after = [
            "local M = {}",
            "function M.keep(x: number): number",
            "\tlocal out = {}",
            "\tfor i = 1, x do",
            "\t\tout[i] = i * 2",
            "\tend",
            "\treturn #out",
            "end",
            "return M",
            "",
        ].join("\n");
        const found = await breaksIn(
            {
                "src/mod.luau": before,
                "src/use.luau": 'local M = require("./mod")\nlocal n = M.oldFn(3)\nreturn n\n',
            },
            "src/mod.luau",
            after,
        );
        assert.ok(
            found.some((line) => /oldFn is gone -> src\/use\.luau:L2/.test(line)),
            `expected oldFn break, got: ${JSON.stringify(found)}`,
        );
    });

    test("Luau: dynamic write onto the returned module table still suppresses", async () => {
        const before = [
            "local M = {}",
            "function M.oldFn(x: number): number",
            "\treturn x * 2",
            "end",
            "return M",
            "",
        ].join("\n");
        const after = [
            "local M = {}",
            'local names = { "oldFn" }',
            "for _, k in names do",
            "\tM[k] = function(x) return x end",
            "end",
            "return M",
            "",
        ].join("\n");
        const found = await breaksIn(
            {
                "src/mod.luau": before,
                "src/use.luau": 'local M = require("./mod")\nlocal n = M.oldFn(3)\nreturn n\n',
            },
            "src/mod.luau",
            after,
        );
        assert.deepEqual(found, []);
    });

    test("JS/TS: local array write and Object.assign({}, ...) do not silence removed export", async () => {
        const before =
            "export function keep(a: number) { return a; }\nexport function oldFn(a: number) { return a; }\n";
        const after =
            "export function keep(a: number) {\n  const out: number[] = [];\n  const copy = Object.assign({}, { a });\n  const k = 0;\n  out[k] = copy.a;\n  return out[0];\n}\n";
        const found = await breaksIn(
            {
                "src/mod.ts": before,
                "src/use.ts": 'import { oldFn } from "./mod";\nexport const v = oldFn(1);\n',
            },
            "src/mod.ts",
            after,
        );
        assert.ok(
            found.some((line) => /oldFn is gone -> .*src\/use\.ts:L2/.test(line)),
            `expected oldFn break, got: ${JSON.stringify(found)}`,
        );
    });

    test("Python: adding a decorated class does not silence removed module function", async () => {
        const before = "def keep(x):\n    return x\n\ndef old_fn(x):\n    return x + 1\n";
        const after =
            "from dataclasses import dataclass\n\n@dataclass\nclass Item:\n    val: int\n\ndef keep(x):\n    return Item(x)\n";
        const found = await breaksIn(
            {
                "mod.py": before,
                "use.py": "from mod import old_fn\nres = old_fn(1)\n",
            },
            "mod.py",
            after,
        );
        assert.ok(
            found.some((line) => /old_fn is gone -> use\.py/.test(line)),
            `expected old_fn break, got: ${JSON.stringify(found)}`,
        );
    });
});

describe("2. Luau FP guards and Rust cfg/visibility rules", () => {
    test("Luau: type-cast barrel re-export seals signature changes from downstream callers", async () => {
        const implBefore = [
            "local Impl = {}",
            "function Impl.encode(codec: number, value: any): number",
            "\treturn codec",
            "end",
            "function Impl.plain(x: number): number",
            "\treturn x",
            "end",
            "return Impl",
            "",
        ].join("\n");
        const implAfter = [
            "local Impl = {}",
            "function Impl.encode(added: string, codec: number, value: any): number",
            "\treturn codec",
            "end",
            "function Impl.plain(x: number): number",
            "\treturn x",
            "end",
            "return Impl",
            "",
        ].join("\n");
        const barrel = [
            'local Impl = require("./Impl")',
            "return {",
            "\tencode = Impl.encode :: (codec: number, value: any) -> number,",
            "\tplain = Impl.plain,",
            "}",
            "",
        ].join("\n");
        const caller = ['local Api = require("./init")', "local r = Api.encode(1, 2)", "return r", ""].join("\n");
        const found = await breaksIn(
            { "src/Impl.luau": implBefore, "src/init.luau": barrel, "src/use.luau": caller },
            "src/Impl.luau",
            implAfter,
        );
        assert.equal(
            found.some((line) => line.includes("src/use.luau")),
            false,
            `downstream caller behind :: cast should not break: ${JSON.stringify(found)}`,
        );
    });

    test("Luau: untyped `: any` receiver suppresses signature warnings, typed require still warns", async () => {
        const implBefore = "local M = {}\nfunction M.run(x: number): number\n\treturn x\nend\nreturn M\n";
        const implAfter = "local M = {}\nfunction M.run(added: string, x: number): number\n\treturn x\nend\nreturn M\n";
        const typedCaller = 'local M = require("./impl")\nlocal r = M.run(1)\nreturn r\n';
        const anyCaller = 'local M: any = (require :: any)("./impl")\nlocal r = M.run(1)\nreturn r\n';
        const found = await breaksIn(
            { "src/impl.luau": implBefore, "src/typed.luau": typedCaller, "src/untyped.luau": anyCaller },
            "src/impl.luau",
            implAfter,
        );
        assert.ok(
            found.some((line) => line.includes("src/typed.luau")),
            `typed caller should break: ${JSON.stringify(found)}`,
        );
        assert.equal(
            found.some((line) => line.includes("src/untyped.luau")),
            false,
            `any-typed caller should not break: ${JSON.stringify(found)}`,
        );
    });

    test("Rust: opt-in #[cfg(feature = ...)] module is skipped while default-compiled caller still breaks", async () => {
        const cargo = '[package]\nname = "demo"\n\n[features]\nexperimental = []\n';
        const lib =
            'pub mod api;\n#[cfg(not(feature = "experimental"))]\n#[path = "disabled.rs"]\nmod imp;\n#[cfg(feature = "experimental")]\n#[path = "enabled.rs"]\nmod imp;\npub mod active;\n';
        const apiBefore =
            'pub struct Cfg;\nimpl Cfg {\n    #[cfg(feature = "experimental")]\n    pub fn exp_fn(&self) -> usize { 1 }\n    pub fn live_fn(&self) -> usize { 2 }\n}\n';
        const apiAfter = "pub struct Cfg;\nimpl Cfg {}\n";
        const enabled = "use crate::api::Cfg;\npub fn f(c: &Cfg) -> usize { c.exp_fn() }\n";
        const disabled = "use crate::api::Cfg;\npub fn f(_c: &Cfg) -> usize { 0 }\n";
        const active = "use crate::api::Cfg;\npub fn g(c: &Cfg) -> usize { c.live_fn() }\n";
        const found = await breaksIn(
            {
                "Cargo.toml": cargo,
                "src/lib.rs": lib,
                "src/api.rs": apiBefore,
                "src/enabled.rs": enabled,
                "src/disabled.rs": disabled,
                "src/active.rs": active,
            },
            "src/api.rs",
            apiAfter,
        );
        assert.equal(
            found.some((line) => line.includes("src/enabled.rs")),
            false,
            `opt-in cfg module should not warn: ${JSON.stringify(found)}`,
        );
        assert.ok(
            found.some((line) => line.includes("src/active.rs")),
            `active default module should still warn: ${JSON.stringify(found)}`,
        );
    });

    test("Rust: pub -> pub(crate) breaks pub use re-export in lib.rs and newly #[cfg(test)] field breaks non-test code", async () => {
        const cargo = '[package]\nname = "demo"\n';
        const lib = "mod item;\npub use crate::item::Widget;\n";
        const itemBefore = "pub struct Widget {\n    pub count: usize,\n}\n";
        const itemAfter = "pub(crate) struct Widget {\n    #[cfg(test)]\n    pub count: usize,\n}\n";
        const useProd =
            "use crate::item::Widget;\npub fn make() -> Widget {\n    Widget { count: 1 }\n}\n#[cfg(test)]\nmod tests {\n    use super::*;\n    fn t() { let _ = Widget { count: 2 }; }\n}\n";
        const found = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": lib, "src/item.rs": itemBefore, "src/prod.rs": useProd },
            "src/item.rs",
            itemAfter,
        );
        assert.ok(
            found.some((line) => /Widget is private now -> src\/lib\.rs:L2/.test(line)),
            `pub use should break on pub(crate): ${JSON.stringify(found)}`,
        );
        assert.ok(
            found.some((line) => /Widget\.count is private now -> src\/prod\.rs:L3/.test(line)),
            `non-test literal should break on #[cfg(test)] field: ${JSON.stringify(found)}`,
        );
        assert.equal(
            found.some((line) => line.includes("src/prod.rs:L7")),
            false,
            `#[cfg(test)] mod tests should not break: ${JSON.stringify(found)}`,
        );
    });
});

describe("3. Static type-change, return-type, async/await, callback, and Luau field-rename drift", () => {
    test("TS: typed variable param retype, return type change, and async flip catch callers with 0 false alarms on alias/widening", async () => {
        const before = [
            "export const check = (path: string): boolean => path.length > 0;",
            "export const join = (a: string): string => a;",
            "export function load(id: string): { ok: boolean } { return { ok: true }; }",
            "",
        ].join("\n");
        const caller = [
            'import { check, join, load } from "./api";',
            "export function run(p: string): string {",
            "  const ok = check(p);",
            "  let out: string;",
            "  out = join(p);",
            "  const res = load(p);",
            "  return res.ok ? out : p;",
            "}",
            "",
        ].join("\n");

        // Retype parameter string -> symbol breaks typed caller arg `p: string`
        const pBreaks = await breaksIn(
            { "src/api.ts": before, "src/use.ts": caller },
            "src/api.ts",
            before.replace("(path: string)", "(path: symbol)"),
        );
        assert.ok(
            pBreaks.some((line) => /check takes symbol/.test(line) && line.includes("src/use.ts:L3")),
            `expected param retype break, got: ${JSON.stringify(pBreaks)}`,
        );

        // False-alarm guard: widening `string` -> `string | number` or type alias `type Str = string` emits 0 breaks
        const widened = await breaksIn(
            { "src/api.ts": before, "src/use.ts": caller },
            "src/api.ts",
            before.replace("(path: string)", "(path: string | number)"),
        );
        assert.deepEqual(widened, []);
        const aliased = await breaksIn(
            { "src/api.ts": before, "src/use.ts": caller },
            "src/api.ts",
            `type Str = string;\n${before.replace("(path: string)", "(path: Str)")}`,
        );
        assert.deepEqual(aliased, []);

        // Return type string -> symbol breaks typed assignment `out = join(p)`
        const rBreaks = await breaksIn(
            { "src/api.ts": before, "src/use.ts": caller },
            "src/api.ts",
            before.replace("join = (a: string): string", "join = (a: string): symbol"),
        );
        assert.ok(
            rBreaks.some((line) => /join returns symbol/.test(line) && line.includes("src/use.ts:L5")),
            `expected return type break, got: ${JSON.stringify(rBreaks)}`,
        );

        // Async flip breaks local sync use `const res = load(p); res.ok`
        const aBreaks = await breaksIn(
            { "src/api.ts": before, "src/use.ts": caller },
            "src/api.ts",
            before.replace(
                "export function load(id: string): { ok: boolean }",
                "export async function load(id: string): Promise<{ ok: boolean }>",
            ),
        );
        assert.ok(
            aBreaks.some((line) => /load has to be awaited/.test(line) && line.includes("src/use.ts:L6")),
            `expected async break, got: ${JSON.stringify(aBreaks)}`,
        );
    });

    test("Go: typed param retype, return type change, and callback value signature check", async () => {
        const goMod = "module demo\n";
        const apiBefore = [
            "package api",
            "type Ctx struct{}",
            "func (c *Ctx) Reset() {}",
            "func NewCtx() *Ctx { return &Ctx{} }",
            "func Use(m func(int) int) {}",
            "func Wrap(x int) int { return x }",
            "",
        ].join("\n");
        const caller = [
            "package main",
            'import "demo/api"',
            "func run(n int) {",
            "\tc := api.NewCtx()",
            "\tc.Reset()",
            "\tapi.Use(api.Wrap)",
            "\t_ = api.Wrap(n)",
            "}",
            "",
        ].join("\n");

        // Return type *Ctx -> chan struct{} breaks `c := api.NewCtx(); c.Reset()`
        const rBreaks = await breaksIn(
            { "go.mod": goMod, "api/api.go": apiBefore, "main.go": caller },
            "api/api.go",
            apiBefore.replace("func NewCtx() *Ctx", "func NewCtx() chan struct{}"),
        );
        assert.ok(
            rBreaks.some((line) => /NewCtx returns chan struct\{\}/.test(line) && line.includes("main.go:L4")),
            `expected Go return type break, got: ${JSON.stringify(rBreaks)}`,
        );

        // Callback value `api.Use(api.Wrap)` breaks when Wrap adds a parameter
        const cbBreaks = await breaksIn(
            { "go.mod": goMod, "api/api.go": apiBefore, "main.go": caller },
            "api/api.go",
            apiBefore.replace("func Wrap(x int) int", "func Wrap(a string, x int) int"),
        );
        assert.ok(
            cbBreaks.some((line) => line.includes("main.go:L6")),
            `expected Go callback break on L6, got: ${JSON.stringify(cbBreaks)}`,
        );

        // Callback value `r.Use(Mw)` breaks when Mw return type changes from named interface to `chan struct{}`
        const mwApi = [
            "package api",
            "type Handler interface { Serve() }",
            "type HandlerFunc func()",
            "func Use(m func(Handler) Handler) {}",
            "func Mw(h Handler) Handler { return h }",
            "func NotFound(fn HandlerFunc) {}",
            "",
        ].join("\n");
        const mwCaller =
            'package main\nimport "demo/api"\nfunc run() {\n\tapi.Use(api.Mw)\n\tapi.NotFound(func() {})\n}\n';
        const mwBreaks = await breaksIn(
            { "go.mod": goMod, "api/api.go": mwApi, "main.go": mwCaller },
            "api/api.go",
            mwApi.replace("func Mw(h Handler) Handler { return h }", "func Mw(h Handler) chan struct{} { return nil }"),
        );
        assert.ok(
            mwBreaks.some((line) => /Mw returns chan struct\{\}/.test(line) && line.includes("main.go:L4")),
            `expected Go interface-callback return break, got: ${JSON.stringify(mwBreaks)}`,
        );
        // Function literal passed to named function type breaks when param retypes to `chan struct{}`
        const fnLitBreaks = await breaksIn(
            { "go.mod": goMod, "api/api.go": mwApi, "main.go": mwCaller },
            "api/api.go",
            mwApi.replace("func NotFound(fn HandlerFunc)", "func NotFound(fn chan struct{})"),
        );
        assert.ok(
            fnLitBreaks.some((line) => /NotFound takes chan struct\{\}/.test(line) && line.includes("main.go:L5")),
            `expected Go func-literal param retype break, got: ${JSON.stringify(fnLitBreaks)}`,
        );
    });

    test("Rust: return type change (`?` / `if let Some` / `Result` wrap) and async fn flip", async () => {
        const cargo = '[package]\nname = "demo"\n';
        const lib = "pub mod api;\npub mod use_it;\n";
        const apiBefore = [
            "pub struct Builder;",
            "impl Builder {",
            "    pub fn step(&mut self) -> &mut Builder { self }",
            "    pub fn count(&self) -> u64 { 1 }",
            "    pub fn maybe(&self) -> Option<u64> { Some(1) }",
            "}",
            "",
        ].join("\n");
        const caller = [
            "use crate::api::Builder;",
            "pub fn run(b: &mut Builder) -> bool {",
            "    let _ = b.step().count();",
            "    let n = b.count();",
            "    if let Some(v) = b.maybe() {",
            "        return n + v > 0;",
            "    }",
            "    false",
            "}",
            "",
        ].join("\n");

        // Wrapping `&mut Builder` into `Result<&mut Builder, ()>` breaks chained `.count()`
        const wrapBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": lib, "src/api.rs": apiBefore, "src/use_it.rs": caller },
            "src/api.rs",
            apiBefore.replace(
                "pub fn step(&mut self) -> &mut Builder { self }",
                "pub fn step(&mut self) -> Result<&mut Builder, ()> { Ok(self) }",
            ),
        );
        assert.ok(
            wrapBreaks.some((line) => /Builder\.step returns Result/.test(line) && line.includes("src/use_it.rs:L3")),
            `expected Rust Result-wrap break, got: ${JSON.stringify(wrapBreaks)}`,
        );

        // `maybe() -> Option<u64>` changed to `std::net::Ipv6Addr` breaks `if let Some(v)`
        const optBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": lib, "src/api.rs": apiBefore, "src/use_it.rs": caller },
            "src/api.rs",
            apiBefore.replace(
                "pub fn maybe(&self) -> Option<u64> { Some(1) }",
                "pub fn maybe(&self) -> std::net::Ipv6Addr { todo!() }",
            ),
        );
        assert.ok(
            optBreaks.some(
                (line) => /Builder\.maybe returns std::net::Ipv6Addr/.test(line) && line.includes("src/use_it.rs:L5"),
            ),
            `expected Rust Option return break, got: ${JSON.stringify(optBreaks)}`,
        );

        // Making `count` async breaks `let n = b.count(); n + v > 0`
        const asyncBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": lib, "src/api.rs": apiBefore, "src/use_it.rs": caller },
            "src/api.rs",
            apiBefore.replace("pub fn count(&self) -> u64", "pub async fn count(&self) -> u64"),
        );
        assert.ok(
            asyncBreaks.some(
                (line) => /Builder\.count has to be awaited/.test(line) && line.includes("src/use_it.rs:L4"),
            ),
            `expected Rust async break, got: ${JSON.stringify(asyncBreaks)}`,
        );

        // Rust `&T` -> owned type breaks `&expr` call; `match fn() { Ok/Err }` & `assert_eq!(fn(), 2)` break on return retype
        const rsApi2 = [
            "pub struct Item;",
            "pub fn inspect(item: &Item) -> Result<bool, ()> { Ok(true) }",
            "pub fn total() -> u64 { 2 }",
            "",
        ].join("\n");
        const rsUse2 = [
            "use crate::api::{Item, inspect, total};",
            "pub fn check(it: Item) -> bool {",
            "    assert_eq!(total(), 2);",
            "    match inspect(&it) {",
            "        Ok(v) => v,",
            "        Err(_) => false,",
            "    }",
            "}",
            "",
        ].join("\n");
        const refBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": lib, "src/api.rs": rsApi2, "src/use_it.rs": rsUse2 },
            "src/api.rs",
            rsApi2.replace("item: &Item", "item: std::net::Ipv6Addr"),
        );
        assert.ok(
            refBreaks.some(
                (line) => /inspect takes std::net::Ipv6Addr/.test(line) && line.includes("src/use_it.rs:L4"),
            ),
            `expected Rust &ref param break, got: ${JSON.stringify(refBreaks)}`,
        );
        const matchBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": lib, "src/api.rs": rsApi2, "src/use_it.rs": rsUse2 },
            "src/api.rs",
            rsApi2.replace("-> Result<bool, ()> { Ok(true) }", "-> std::net::Ipv6Addr { todo!() }"),
        );
        assert.ok(
            matchBreaks.some(
                (line) => /inspect returns std::net::Ipv6Addr/.test(line) && line.includes("src/use_it.rs:L4"),
            ),
            `expected Rust match Result break, got: ${JSON.stringify(matchBreaks)}`,
        );
        const assertEqBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": lib, "src/api.rs": rsApi2, "src/use_it.rs": rsUse2 },
            "src/api.rs",
            rsApi2.replace("pub fn total() -> u64 { 2 }", "pub fn total() -> std::net::Ipv6Addr { todo!() }"),
        );
        assert.ok(
            assertEqBreaks.some(
                (line) => /total returns std::net::Ipv6Addr/.test(line) && line.includes("src/use_it.rs:L3"),
            ),
            `expected Rust assert_eq return break, got: ${JSON.stringify(assertEqBreaks)}`,
        );
    });

    test("Luau: export type field rename catches typed parameter & table literal callers", async () => {
        const before = [
            "export type Writer = {",
            "\tbuf: buffer,",
            "\tpos: number,",
            "}",
            "local Cursor = {}",
            "function Cursor.create(): Writer",
            "\treturn { buf = buffer.create(8), pos = 0 }",
            "end",
            "return Cursor",
            "",
        ].join("\n");
        const after = before.replace("\tbuf: buffer,", "\tbufRenamed: buffer,");
        const caller = [
            'local Cursor = require("./Cursor")',
            "local function write(w: Cursor.Writer)",
            "\treturn w.buf",
            "end",
            "return write",
            "",
        ].join("\n");
        const found = await breaksIn({ "src/Cursor.luau": before, "src/use.luau": caller }, "src/Cursor.luau", after);
        assert.ok(
            found.some((line) => /Writer\.buf is gone -> src\/use\.luau:L3/.test(line)),
            `expected Luau field rename break, got: ${JSON.stringify(found)}`,
        );
    });
});

describe("4. script-and-tests MAX_USERS fallback priority and formatBreaks file-first overflow", () => {
    test("direct importers beat >160 unrelated files mentioning a changed name after index rebuild", async () => {
        const files = {
            "src/core/api.js": "export function format(x) { return x; }\nexport function helper() { return 1; }\n",
            "src/core/real_caller.js":
                'import { format, helper } from "./api.js";\nexport const v = format(helper());\n',
        };
        for (let i = 0; i < 165; i++) {
            files[`other/noise_${String(i).padStart(3, "0")}.js`] = `export function f${i}() { return "format"; }\n`;
        }
        const after = "export function helper() { return 1; }\n";
        const found = await breaksIn(files, "src/core/api.js", after, {
            rebuildIndex: true,
            isIndexed: true,
        });
        assert.ok(
            found.some((line) => line.includes("src/core/real_caller.js:L2")),
            `direct importer must not be truncated by 165 noise files: ${JSON.stringify(found)}`,
        );
    });

    test("formatBreaks shows distinct broken files before repeating lines in one file when overflowing budget", () => {
        const callers = [
            ...Array.from({ length: 20 }, (_, i) => ({ file: "src/a_heavy_caller.ts", line: i + 10 })),
            { file: "src/b_second_caller.ts", line: 5 },
            { file: "src/c_third_caller.ts", line: 8 },
        ];
        const text = formatBreaks([{ symbol: "run", reason: "is gone", file: "src/api.ts", callers }], {
            maxBytes: 200,
        });
        assert.ok(text.includes("src/a_heavy_caller.ts:L10"), text);
        assert.ok(text.includes("src/b_second_caller.ts:L5"), text);
        assert.ok(text.includes("src/c_third_caller.ts:L8"), text);
    });
});

describe("5. Text-links drift detection (config keys, CLI flags, env vars, sibling manifests) with 0 false alarms", () => {
    test("removed config key warns .rst docs and code readers, skips upgrading.rst and docstrings", async () => {
        const appBefore = [
            "class App:",
            "    default_config = {",
            '        "MY_MIME_TYPE": "application/json",',
            '        "KEEP_KEY": True,',
            "    }",
            "",
        ].join("\n");
        const appAfter = ["class App:", "    default_config = {", '        "KEEP_KEY": True,', "    }", ""].join("\n");
        const root = await makeRepo({
            "src/app.py": appBefore,
            "src/provider.py": 'def render(app):\n    return app.config["MY_MIME_TYPE"]\n',
            "docs/config.rst": "Config\n======\n\n.. py:data:: MY_MIME_TYPE\n\n   Uses ``MY_MIME_TYPE``.\n",
            "docs/upgrading.rst": "Upgrading\n=========\n\nRemoved ``MY_MIME_TYPE`` in 2.0.\n",
        });
        writeFileSync(join(root, "src/app.py"), appAfter);
        const findings = findTextContractDrift(root, {
            file: "src/app.py",
            beforeText: appBefore,
            afterText: appAfter,
        });
        assert.ok(findings.some((f) => f.path === "docs/config.rst" && f.ref === "MY_MIME_TYPE"));
        assert.ok(findings.some((f) => f.path === "src/provider.py" && f.ref === "MY_MIME_TYPE"));
        assert.equal(
            findings.some((f) => f.path === "docs/upgrading.rst"),
            false,
            "upgrading.rst must not false-alarm",
        );

        // Docstring-only removal emits 0 findings
        const docOnlyBefore = 'def helper():\n    """Mentions ``MY_MIME_TYPE``."""\n    return 1\n';
        const docOnlyAfter = "def helper():\n    return 1\n";
        const docOnlyFindings = findTextContractDrift(root, {
            file: "src/helper.py",
            beforeText: docOnlyBefore,
            afterText: docOnlyAfter,
        });
        assert.deepEqual(docOnlyFindings, []);

        // Abstracting entire default_config dict (`default_config: dict`) even beside remaining ConfigAttribute emits 0 findings
        const abstractFindings = findTextContractDrift(root, {
            file: "src/app.py",
            beforeText: `${appBefore}    other = ConfigAttribute("OTHER_KEY")\n`,
            afterText: 'class App:\n    default_config: dict\n    other = ConfigAttribute("OTHER_KEY")\n',
        });
        assert.deepEqual(abstractFindings, []);
    });

    test("removed declared CLI option warns .rst/.md docs; external tool flag in workflow stays quiet", async () => {
        const cliBefore = [
            '@app.option("--eager-mode/--lazy-mode", default=False)',
            "def run(eager_mode):",
            "    pass",
            "",
        ].join("\n");
        const cliAfter = ["def run():", "    pass", ""].join("\n");
        const root = await makeRepo({
            "src/cli.py": cliBefore,
            "docs/server.rst": "Server\n======\n\nPass ``--lazy-mode`` to defer loading.\n",
            "docs/guide.md": "Use `--lazy-mode` when needed.\n",
            ".github/workflows/ci.yml": "jobs:\n  test:\n    steps:\n      - run: pytest --strict-markers\n",
        });
        writeFileSync(join(root, "src/cli.py"), cliAfter);
        const findings = findTextContractDrift(root, {
            file: "src/cli.py",
            beforeText: cliBefore,
            afterText: cliAfter,
        });
        assert.ok(findings.some((f) => f.path === "docs/server.rst" && f.ref === "--lazy-mode"));
        assert.ok(findings.some((f) => f.path === "docs/guide.md" && f.ref === "--lazy-mode"));

        // Workflow edit removing external tool flag stays quiet
        const ciFindings = findTextContractDrift(root, {
            file: ".github/workflows/ci.yml",
            beforeText: "run: pytest --strict-markers\n",
            afterText: "run: pytest\n",
        });
        assert.deepEqual(ciFindings, []);
    });

    test("env-var producer/consumer symmetry warns peer code and docs, stays quiet on external env vars", async () => {
        const cliBefore = 'import os\ndef start():\n    os.environ["APP_FROM_CLI"] = "1"\n';
        const cliAfter = "import os\ndef start():\n    pass\n";
        const appSrc =
            'import os\ndef check():\n    if os.environ.get("APP_FROM_CLI") == "1":\n        return True\n    return os.environ.get("EXT_HOST_VAR")\n';
        const root = await makeRepo({
            "src/cli.py": cliBefore,
            "src/app.py": appSrc,
            "tests/conftest.py": 'def fix(mp):\n    mp.delenv("APP_FROM_CLI")\n',
        });
        writeFileSync(join(root, "src/cli.py"), cliAfter);
        const prodRemoved = findTextContractDrift(root, {
            file: "src/cli.py",
            beforeText: cliBefore,
            afterText: cliAfter,
        });
        assert.ok(prodRemoved.some((f) => f.path === "src/app.py" && f.ref === "APP_FROM_CLI"));
        assert.equal(
            prodRemoved.some((f) => f.path === "tests/conftest.py"),
            false,
            "test fixture delenv must not false-alarm",
        );

        // Removing read of external env var `EXT_HOST_VAR` (never written in repo) produces 0 warnings
        const extRemoved = findTextContractDrift(root, {
            file: "src/app.py",
            beforeText: appSrc,
            afterText: appSrc.replace('return os.environ.get("EXT_HOST_VAR")', "return None"),
        });
        assert.deepEqual(extRemoved, []);

        // Major file split removing >150 lines & >35% of the file must not false-alarm on sole-consumer removal
        const filler = Array.from({ length: 200 }, (_, i) => `def helper_${i}():\n    return ${i}\n`).join("");
        const bigBefore = `${appSrc}\n${filler}`;
        const bigAfter = "import os\ndef core():\n    return 1\n";
        const splitFindings = findTextContractDrift(root, {
            file: "src/app.py",
            beforeText: bigBefore,
            afterText: bigAfter,
        });
        assert.deepEqual(splitFindings, [], "major file split must not trigger sole-consumer false alarm");
    });

    test("package.json removed export subpath warns sibling jsr.json", async () => {
        const pkgBefore = JSON.stringify({ exports: { ".": "./dist/index.js", "./edge": "./dist/edge.js" } }, null, 2);
        const pkgAfter = JSON.stringify({ exports: { ".": "./dist/index.js" } }, null, 2);
        const jsr = JSON.stringify({ exports: { ".": "./src/index.ts", "./edge": "./src/edge.ts" } }, null, 2);
        const root = await makeRepo({ "package.json": pkgBefore, "jsr.json": jsr });
        writeFileSync(join(root, "package.json"), pkgAfter);
        const findings = findTextContractDrift(root, {
            file: "package.json",
            beforeText: pkgBefore,
            afterText: pkgAfter,
        });
        assert.ok(findings.some((f) => f.path === "jsr.json" && f.ref === "./edge"));
    });
});
