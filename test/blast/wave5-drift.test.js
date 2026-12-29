import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { describeBreak, findBreaks } from "../../src/blast/breaks.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammars } from "../../src/graph/grammars.js";

const dirs = [];

async function makeRepo(files) {
    const root = mkdtempSync(join(tmpdir(), "plexer-w5-drift-"));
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

describe("Wave 5 Drift Engine D1: Rust Cargo features and visibility boundaries", () => {
    test("multi-line Cargo.toml [features] default array catches default-feature removals while ignoring opt-in features", async () => {
        const cargo = [
            "[package]",
            'name = "demo"',
            'version = "0.1.0"',
            "",
            "[features]",
            "default = [",
            '    "std", # standard library',
            '    "help",',
            "]",
            "std = []",
            'help = ["std"]',
            "unstable = []",
            "",
        ].join("\n");
        const libBefore = [
            "pub mod caller;",
            '#[cfg(feature = "help")]',
            "pub fn render_help() -> usize { 1 }",
            '#[cfg(feature = "unstable")]',
            "pub fn experimental_api() -> usize { 2 }",
            "",
        ].join("\n");
        const caller = [
            "pub fn run() -> usize {",
            "    crate::render_help() + crate::experimental_api()",
            "}",
            "",
        ].join("\n");

        const helpRemoved = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": libBefore, "src/caller.rs": caller },
            "src/lib.rs",
            libBefore.replace('#[cfg(feature = "help")]\npub fn render_help() -> usize { 1 }\n', ""),
        );
        assert.ok(
            helpRemoved.some((b) => /render_help is gone -> src\/caller\.rs:L2/.test(b)),
            `expected default-feature removal break, got: ${JSON.stringify(helpRemoved)}`,
        );

        const optInRemoved = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": libBefore, "src/caller.rs": caller },
            "src/lib.rs",
            libBefore.replace('#[cfg(feature = "unstable")]\npub fn experimental_api() -> usize { 2 }\n', ""),
        );
        assert.deepEqual(optInRemoved, []);
    });

    test("workspace root Cargo.toml merges unconditionally enabled and root-default cross-crate features", async () => {
        const rootCargo = [
            "[workspace]",
            'members = ["crates/sub"]',
            "",
            "[features]",
            'default = ["sub/cross_feat"]',
            "",
            "[dependencies]",
            'sub = { path = "crates/sub", features = ["ws_feat"] }',
            "",
        ].join("\n");
        const subCargo = [
            "[package]",
            'name = "sub"',
            'version = "0.1.0"',
            "",
            "[features]",
            "default = []",
            "ws_feat = []",
            "cross_feat = []",
            "still_opt_in = []",
            "",
        ].join("\n");
        const subLib = [
            "pub mod use_sub;",
            '#[cfg(feature = "ws_feat")]',
            "pub fn ws_fn() -> usize { 1 }",
            '#[cfg(feature = "cross_feat")]',
            "pub fn cross_fn() -> usize { 2 }",
            '#[cfg(feature = "still_opt_in")]',
            "pub fn opt_fn() -> usize { 3 }",
            "",
        ].join("\n");
        const useSub = [
            "pub fn call_all() -> usize {",
            "    crate::ws_fn() + crate::cross_fn() + crate::opt_fn()",
            "}",
            "",
        ].join("\n");
        const files = {
            "Cargo.toml": rootCargo,
            "crates/sub/Cargo.toml": subCargo,
            "crates/sub/src/lib.rs": subLib,
            "crates/sub/src/use_sub.rs": useSub,
        };

        const wsBreaks = await breaksIn(
            files,
            "crates/sub/src/lib.rs",
            subLib.replace('#[cfg(feature = "ws_feat")]\npub fn ws_fn() -> usize { 1 }\n', ""),
        );
        assert.ok(
            wsBreaks.some((b) => /ws_fn is gone -> crates\/sub\/src\/use_sub\.rs:L2/.test(b)),
            `expected workspace-enabled feature break, got: ${JSON.stringify(wsBreaks)}`,
        );

        const crossBreaks = await breaksIn(
            files,
            "crates/sub/src/lib.rs",
            subLib.replace('#[cfg(feature = "cross_feat")]\npub fn cross_fn() -> usize { 2 }\n', ""),
        );
        assert.ok(
            crossBreaks.some((b) => /cross_fn is gone -> crates\/sub\/src\/use_sub\.rs:L2/.test(b)),
            `expected root default cross-crate feature break, got: ${JSON.stringify(crossBreaks)}`,
        );

        const optBreaks = await breaksIn(
            files,
            "crates/sub/src/lib.rs",
            subLib.replace('#[cfg(feature = "still_opt_in")]\npub fn opt_fn() -> usize { 3 }\n', ""),
        );
        assert.deepEqual(optBreaks, []);
    });

    test("pub(crate), pub(super), and pub(in ...) visibility boundaries distinguish external targets and module subtrees", async () => {
        const cargo = '[package]\nname = "mylib"\nversion = "0.1.0"\n';
        const libRs = ["pub mod sub;", "pub mod other;", "pub fn top_api() -> usize { 1 }", ""].join("\n");
        const subMod = [
            "pub mod child;",
            "pub fn call_child() -> usize { child::deep_fn() }",
            "pub fn call_top() -> usize { crate::top_api() }",
            "",
        ].join("\n");
        const childRs = [
            "pub mod nested;",
            "pub fn deep_fn() -> usize { 42 }",
            "pub fn scoped_fn() -> usize { 7 }",
            "",
        ].join("\n");
        const nestedRs = ["pub fn use_parent() -> usize { super::deep_fn() + super::scoped_fn() }", ""].join("\n");
        const otherMod = [
            "pub fn use_sibling() -> usize {",
            "    crate::sub::child::deep_fn() + crate::sub::child::scoped_fn()",
            "}",
            "",
        ].join("\n");
        const intTest = ["use mylib::top_api;", "fn test_it() { let _ = top_api(); }", ""].join("\n");
        const exampleRs = ["use mylib::top_api;", "fn main() { let _ = top_api(); }", ""].join("\n");
        const binRs = ["use mylib::top_api;", "fn main() { let _ = top_api(); }", ""].join("\n");
        const files = {
            "Cargo.toml": cargo,
            "src/lib.rs": libRs,
            "src/sub.rs": subMod,
            "src/sub/child.rs": childRs,
            "src/sub/child/nested.rs": nestedRs,
            "src/other/mod.rs": otherMod,
            "tests/integration.rs": intTest,
            "examples/demo.rs": exampleRs,
            "src/bin/cli.rs": binRs,
        };

        // Narrowing `pub fn top_api` -> `pub(crate) fn top_api`: external targets warn, same-crate `src/sub.rs` does NOT.
        const crateBreaks = await breaksIn(
            files,
            "src/lib.rs",
            libRs.replace("pub fn top_api()", "pub(crate) fn top_api()"),
        );
        assert.ok(
            crateBreaks.some((b) => /top_api is private now/.test(b) && b.includes("tests/integration.rs")),
            `expected tests/integration.rs break, got: ${JSON.stringify(crateBreaks)}`,
        );
        assert.ok(
            crateBreaks.some((b) => /top_api is private now/.test(b) && b.includes("examples/demo.rs")),
            `expected examples/demo.rs break, got: ${JSON.stringify(crateBreaks)}`,
        );
        assert.ok(
            crateBreaks.some((b) => /top_api is private now/.test(b) && b.includes("src/bin/cli.rs")),
            `expected src/bin/cli.rs break, got: ${JSON.stringify(crateBreaks)}`,
        );
        assert.ok(
            !crateBreaks.some((b) => b.includes("src/sub.rs")),
            `same-crate src/sub.rs must NOT warn on pub(crate), got: ${JSON.stringify(crateBreaks)}`,
        );

        // Narrowing `pub fn deep_fn` -> `pub(super) fn deep_fn`: `src/other/mod.rs` warns, `src/sub.rs` & `nested.rs` do NOT.
        const superBreaks = await breaksIn(
            files,
            "src/sub/child.rs",
            childRs.replace("pub fn deep_fn()", "pub(super) fn deep_fn()"),
        );
        assert.ok(
            superBreaks.some((b) => /deep_fn is private now/.test(b) && b.includes("src/other/mod.rs")),
            `expected sibling src/other/mod.rs break, got: ${JSON.stringify(superBreaks)}`,
        );
        assert.ok(
            !superBreaks.some((b) => b.includes("src/sub.rs") || b.includes("src/sub/child/nested.rs")),
            `parent/child modules must NOT warn on pub(super), got: ${JSON.stringify(superBreaks)}`,
        );

        // Narrowing `pub fn scoped_fn` -> `pub(in crate::sub) fn scoped_fn`: `src/other/mod.rs` warns, `nested.rs` does NOT.
        const inBreaks = await breaksIn(
            files,
            "src/sub/child.rs",
            childRs.replace("pub fn scoped_fn()", "pub(in crate::sub) fn scoped_fn()"),
        );
        assert.ok(
            inBreaks.some((b) => /scoped_fn is private now/.test(b) && b.includes("src/other/mod.rs")),
            `expected sibling break on pub(in crate::sub), got: ${JSON.stringify(inBreaks)}`,
        );
        assert.ok(
            !inBreaks.some((b) => b.includes("src/sub/child/nested.rs")),
            `descendant module must NOT warn on pub(in crate::sub), got: ${JSON.stringify(inBreaks)}`,
        );

        // Dual-target crate (both src/lib.rs and src/main.rs with `mod cli;`): narrowing `pub fn init` -> `pub(crate) fn init`
        // in src/main.rs must NOT warn on src/cli.rs (symmetric mainOwnsCaller guard).
        const dualFiles = {
            "Cargo.toml": cargo,
            "src/lib.rs": "pub fn lib_fn() -> usize { 1 }\n",
            "src/main.rs": "mod cli;\npub fn init() -> usize { 1 }\nfn main() { let _ = cli::run(); }\n",
            "src/cli.rs": "pub fn run() -> usize { crate::init() }\n",
        };
        const dualBreaks = await breaksIn(
            dualFiles,
            "src/main.rs",
            dualFiles["src/main.rs"].replace("pub fn init()", "pub(crate) fn init()"),
        );
        assert.deepEqual(dualBreaks, []);
    });
});

describe("Wave 5 Drift Engine D2: Return-type break detection (Go, Rust, TS)", () => {
    test("Go multi-return slot retypes, arity changes, var_spec, and harmless negative controls", async () => {
        const apiBefore = [
            "package demo",
            'func Fetch() (string, error) { return "ok", nil }',
            'func Single() string { return "ok" }',
            "",
        ].join("\n");
        const callerUse = [
            "package demo",
            "func UseStr() {",
            "    s, err := Fetch()",
            '    _ = s + "!"',
            "    _ = err",
            "}",
            "func UseSingle() {",
            "    var out string = Single()",
            "    _ = out",
            "}",
            "",
        ].join("\n");
        const callerIgnore = [
            "package demo",
            "func IgnoreSlot() {",
            "    _, err := Fetch()",
            "    _ = err",
            "    Fetch()",
            "}",
            "",
        ].join("\n");

        // Slot 0 changes string -> int: UseStr warns, IgnoreSlot does NOT warn.
        const slotBreaks = await breaksIn(
            { "go.mod": "module demo\n", "api.go": apiBefore, "use.go": callerUse, "ign.go": callerIgnore },
            "api.go",
            apiBefore.replace("func Fetch() (string, error)", "func Fetch() (int, error)"),
        );
        assert.ok(
            slotBreaks.some(
                (b) => /Fetch returns \(int, error\), not \(string, error\)/.test(b) && b.includes("use.go:L3"),
            ),
            `expected Go multi-return slot break, got: ${JSON.stringify(slotBreaks)}`,
        );
        assert.ok(
            !slotBreaks.some((b) => b.includes("ign.go")),
            `ignored slot \`_, err := Fetch()\` must NOT warn, got: ${JSON.stringify(slotBreaks)}`,
        );

        // Arity change `(string, error)` -> `string`: `s, err := Fetch()` and `_, err := Fetch()` warn, bare `Fetch()` does NOT.
        const arityBreaks = await breaksIn(
            { "go.mod": "module demo\n", "api.go": apiBefore, "use.go": callerUse, "ign.go": callerIgnore },
            "api.go",
            apiBefore.replace(
                'func Fetch() (string, error) { return "ok", nil }',
                'func Fetch() string { return "ok" }',
            ),
        );
        assert.ok(
            arityBreaks.some((b) => /Fetch returns string/.test(b) && b.includes("use.go:L3")),
            `expected Go multi-return arity break on use.go:L3, got: ${JSON.stringify(arityBreaks)}`,
        );
        assert.ok(
            !arityBreaks.some((b) => b.includes("ign.go:L5")),
            `bare ignored Fetch() on ign.go:L5 must NOT warn, got: ${JSON.stringify(arityBreaks)}`,
        );

        // Go `var out string = Single()` when `Single()` returns `int`.
        const varSpecBreaks = await breaksIn(
            { "go.mod": "module demo\n", "api.go": apiBefore, "use.go": callerUse },
            "api.go",
            apiBefore.replace('func Single() string { return "ok" }', "func Single() int { return 1 }"),
        );
        assert.ok(
            varSpecBreaks.some((b) => /Single returns int, not string/.test(b) && b.includes("use.go:L8")),
            `expected Go var_spec return break, got: ${JSON.stringify(varSpecBreaks)}`,
        );

        // Harmless named return refactor `(string, error)` -> `(val string, err error)` -> 0 FA.
        const namedReturnSafe = await breaksIn(
            { "go.mod": "module demo\n", "api.go": apiBefore, "use.go": callerUse },
            "api.go",
            apiBefore.replace("func Fetch() (string, error)", "func Fetch() (val string, err error)"),
        );
        assert.deepEqual(namedReturnSafe, []);
    });

    test("Rust Result/Option inner propagation (?, unwrap, if let, match), concrete nominals, and field_initializer", async () => {
        const cargo = '[package]\nname = "demo"\nversion = "0.1.0"\n';
        const libRs = "pub mod api;\npub mod caller;\n";
        const apiBefore = [
            "pub struct MyErr;",
            "pub struct OtherErr;",
            "pub struct Foo;",
            "impl Foo { pub fn only_foo(&self) -> usize { 1 } }",
            "pub struct Bar;",
            "impl Bar { pub fn only_bar(&self) -> usize { 2 } }",
            "pub struct Holder { pub item: Foo }",
            "pub fn load_res() -> Result<String, MyErr> { Ok(String::new()) }",
            "pub fn load_opt() -> Option<String> { Some(String::new()) }",
            "pub fn make_foo() -> Foo { Foo }",
            "pub fn takes_foo(_f: Foo) {}",
            "",
        ].join("\n");
        const callerRs = [
            "use crate::api::{load_opt, load_res, make_foo, takes_foo, Foo, Holder, MyErr};",
            "pub fn use_try() -> Result<usize, MyErr> {",
            "    let s = load_res()?;",
            "    Ok(s.len())",
            "}",
            "pub fn use_mut_unwrap() -> bool {",
            "    let mut s = load_res().unwrap();",
            '    s.starts_with("a")',
            "}",
            "pub fn ignore_res() -> Result<(), MyErr> {",
            "    let _ = load_res()?;",
            "    Ok(())",
            "}",
            "pub fn use_opt() {",
            "    if let Some(s) = load_opt() { let _ = s.trim(); }",
            "    let _ = load_opt().is_some();",
            "}",
            "pub fn use_nominal_ret() -> Foo { make_foo() }",
            "pub fn use_nominal_let() { let _x: Foo = make_foo(); }",
            "pub fn use_nominal_field() -> Holder { Holder { item: make_foo() } }",
            "pub fn use_nominal_method() -> usize { make_foo().only_foo() }",
            "pub fn use_nominal_arg() { takes_foo(make_foo()); }",
            "",
        ].join("\n");
        const files = { "Cargo.toml": cargo, "src/lib.rs": libRs, "src/api.rs": apiBefore, "src/caller.rs": callerRs };

        // Result<String, MyErr> -> Result<usize, MyErr>
        const resBreaks = await breaksIn(
            files,
            "src/api.rs",
            apiBefore.replace("-> Result<String, MyErr>", "-> Result<usize, MyErr>"),
        );
        assert.ok(
            resBreaks.some((b) => /load_res returns Result<usize, MyErr>/.test(b) && b.includes("src/caller.rs:L3")),
            `expected Result ? break on L3, got: ${JSON.stringify(resBreaks)}`,
        );
        assert.ok(
            resBreaks.some((b) => /load_res returns Result<usize, MyErr>/.test(b) && b.includes("src/caller.rs:L7")),
            `expected Result mut unwrap break on L7, got: ${JSON.stringify(resBreaks)}`,
        );
        assert.ok(
            !resBreaks.some((b) => b.includes("src/caller.rs:L11")),
            `let _ = load_res()? on L11 must NOT warn, got: ${JSON.stringify(resBreaks)}`,
        );

        // Error-only change Result<String, MyErr> -> Result<String, OtherErr> must NOT warn on `?` or `.unwrap()`
        const errOnlySafe = await breaksIn(
            files,
            "src/api.rs",
            apiBefore.replace("-> Result<String, MyErr>", "-> Result<String, OtherErr>"),
        );
        assert.deepEqual(errOnlySafe, []);

        // Option<String> -> Option<usize>
        const optBreaks = await breaksIn(
            files,
            "src/api.rs",
            apiBefore.replace("-> Option<String>", "-> Option<usize>"),
        );
        assert.ok(
            optBreaks.some((b) => /load_opt returns Option<usize>/.test(b) && b.includes("src/caller.rs:L15")),
            `expected Option if-let break on L15, got: ${JSON.stringify(optBreaks)}`,
        );
        assert.ok(
            !optBreaks.some((b) => b.includes("src/caller.rs:L16")),
            `load_opt().is_some() on L16 must NOT warn, got: ${JSON.stringify(optBreaks)}`,
        );

        // Concrete nominal Foo -> Bar
        const nomBreaks = await breaksIn(
            files,
            "src/api.rs",
            apiBefore.replace("pub fn make_foo() -> Foo { Foo }", "pub fn make_foo() -> Bar { Bar }"),
        );
        for (const ln of ["L18", "L19", "L20", "L21", "L22"]) {
            assert.ok(
                nomBreaks.some((b) => /make_foo returns Bar, not Foo/.test(b) && b.includes(`src/caller.rs:${ln}`)),
                `expected nominal break at ${ln}, got: ${JSON.stringify(nomBreaks)}`,
            );
        }

        // Harmless type-alias refactor `type FooAlias = Foo` -> 0 FA.
        const aliasSafe = await breaksIn(
            files,
            "src/api.rs",
            apiBefore.replace(
                "pub fn make_foo() -> Foo { Foo }",
                "pub type FooAlias = Foo;\npub fn make_foo() -> FooAlias { Foo }",
            ),
        );
        assert.deepEqual(aliasSafe, []);

        // External trait default methods (e.g. `Iterator::collect`) on concrete nominals must NOT false-alarm,
        // while missing field accesses on the same concrete nominals still break.
        const iterApi = [
            "pub struct OldIter { pub tag: usize }",
            "impl Iterator for OldIter { type Item = usize; fn next(&mut self) -> Option<usize> { None } }",
            "pub struct NewIter;",
            "impl Iterator for NewIter { type Item = usize; fn next(&mut self) -> Option<usize> { None } }",
            "pub fn make_iter() -> OldIter { OldIter { tag: 1 } }",
            "",
        ].join("\n");
        const iterCaller = [
            "use crate::api::make_iter;",
            "pub fn collect_it() -> Vec<usize> { make_iter().collect() }",
            "pub fn read_tag() -> usize { make_iter().tag }",
            "",
        ].join("\n");
        const iterBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": libRs, "src/api.rs": iterApi, "src/caller.rs": iterCaller },
            "src/api.rs",
            iterApi.replace(
                "pub fn make_iter() -> OldIter { OldIter { tag: 1 } }",
                "pub fn make_iter() -> NewIter { NewIter }",
            ),
        );
        assert.ok(
            !iterBreaks.some((b) => b.includes("src/caller.rs:L2")),
            `Iterator::collect default method on L2 must NOT false-alarm, got: ${JSON.stringify(iterBreaks)}`,
        );
        assert.ok(
            iterBreaks.some((b) => /make_iter returns NewIter, not OldIter/.test(b) && b.includes("src/caller.rs:L3")),
            `missing field access .tag on L3 must still warn, got: ${JSON.stringify(iterBreaks)}`,
        );

        // Universal blanket methods (borrow, type_id) and crate-local blanket `impl<T> MyExt for T` must NOT false-alarm.
        const blanketApi = [
            "pub trait MyExt { fn ext_op(&self) -> usize; }",
            "impl<T> MyExt for T { fn ext_op(&self) -> usize { 1 } }",
            "pub struct SrcType;",
            "pub struct DstType;",
            "pub fn make_item() -> SrcType { SrcType }",
            "",
        ].join("\n");
        const blanketCaller = [
            "use std::any::Any;",
            "use std::borrow::Borrow;",
            "use crate::api::{make_item, MyExt};",
            "pub fn use_blankets() {",
            "    let _ = make_item().ext_op();",
            "    let _ = make_item().borrow();",
            "    let _ = make_item().type_id();",
            "}",
            "",
        ].join("\n");
        const blanketBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": libRs, "src/api.rs": blanketApi, "src/caller.rs": blanketCaller },
            "src/api.rs",
            blanketApi.replace(
                "pub fn make_item() -> SrcType { SrcType }",
                "pub fn make_item() -> DstType { DstType }",
            ),
        );
        assert.deepEqual(blanketBreaks, []);
    });

    test("TS Promise<string> -> Promise<number> propagates across await with 0 FA on unused await", async () => {
        const apiBefore = 'export async function fetchName(): Promise<string> { return "ok"; }\n';
        const caller = [
            'import { fetchName } from "./api";',
            "export async function useTrim() { const s = await fetchName(); return s.trim(); }",
            "export async function useTyped() { const s: string = await fetchName(); return s; }",
            "export async function useRet(): Promise<string> { return await fetchName(); }",
            "export async function useUnused() { await fetchName(); }",
            "export async function useToString() { const s = await fetchName(); return s.toString(); }",
            "",
        ].join("\n");

        const breaks = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            "export async function fetchName(): Promise<number> { return 1; }\n",
        );
        for (const ln of ["L2", "L3", "L4"]) {
            assert.ok(
                breaks.some((b) => /fetchName returns Promise<number>/.test(b) && b.includes(`src/use.ts:${ln}`)),
                `expected Promise inner break at ${ln}, got: ${JSON.stringify(breaks)}`,
            );
        }
        assert.ok(
            !breaks.some((b) => b.includes("src/use.ts:L5") || b.includes("src/use.ts:L6")),
            `unused await and .toString() must NOT warn, got: ${JSON.stringify(breaks)}`,
        );
    });
});

describe("Wave 5 Drift Engine D3: Async conversion detection", () => {
    test("Rust implicit tail return and typed let warn while awaited async caller stays clean", async () => {
        const cargo = '[package]\nname = "demo"\nversion = "0.1.0"\n';
        const libRs = "pub mod api;\npub mod caller;\n";
        const apiBefore = "pub fn compute() -> usize { 1 }\n";
        const callerRs = [
            "use crate::api::compute;",
            "pub fn sync_tail() -> usize { compute() }",
            "pub fn sync_let() { let _x: usize = compute(); }",
            "pub async fn ok_async() -> usize { compute().await }",
            "",
        ].join("\n");

        const breaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": libRs, "src/api.rs": apiBefore, "src/caller.rs": callerRs },
            "src/api.rs",
            "pub async fn compute() -> usize { 1 }\n",
        );
        assert.ok(
            breaks.some((b) => /compute has to be awaited/.test(b) && b.includes("src/caller.rs:L2")),
            `expected Rust implicit tail async break on L2, got: ${JSON.stringify(breaks)}`,
        );
        assert.ok(
            breaks.some((b) => /compute has to be awaited/.test(b) && b.includes("src/caller.rs:L3")),
            `expected Rust typed let async break on L3, got: ${JSON.stringify(breaks)}`,
        );
        assert.ok(
            !breaks.some((b) => b.includes("src/caller.rs:L4")),
            `awaited Rust call on L4 must NOT warn, got: ${JSON.stringify(breaks)}`,
        );
    });

    test("TS arrow return, explicit non-Promise var, outer typed arg, and assert.*Equal warn with 0 FA on Promise/unknown/async", async () => {
        const apiBefore = [
            'export function load(): string { return "ok"; }',
            "export function takesStr(_s: string): void {}",
            "",
        ].join("\n");
        const caller = [
            'import assert from "node:assert/strict";',
            'import { load, takesStr } from "./api";',
            "export const arrowRet = (): string => load();",
            "export function typedVar() { const s: string = load(); return s; }",
            "export function outerArg() { takesStr(load()); }",
            'export function testAssert() { assert.strictEqual(load(), "ok"); }',
            "export const okAsync = async () => load();",
            "export const okAll = () => Promise.all([load()]);",
            "export function okPromise() { const p: Promise<string> = load(); return p; }",
            "export function okUnknown() { const x: unknown = load(); const o: object = load(); const e: {} = load(); return [x, o, e]; }",
            "",
        ].join("\n");

        const breaks = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace(
                'export function load(): string { return "ok"; }',
                'export async function load(): Promise<string> { return "ok"; }',
            ),
        );
        for (const ln of ["L3", "L4", "L5", "L6"]) {
            assert.ok(
                breaks.some((b) => /load has to be awaited/.test(b) && b.includes(`src/use.ts:${ln}`)),
                `expected TS async break at ${ln}, got: ${JSON.stringify(breaks)}`,
            );
        }
        for (const ln of ["L7", "L8", "L9", "L10"]) {
            assert.ok(
                !breaks.some((b) => b.includes(`src/use.ts:${ln}`)),
                `safe async consumer at ${ln} must NOT warn, got: ${JSON.stringify(breaks)}`,
            );
        }

        // 0-FA guards: 2-hop cross-file Promise alias, unknown third-party external type, empty/ambient interface,
        // `object` alias, and complex lookup/conditional types, plus diamond non-Promise union TP check.
        const typesTs = [
            "export type Inner = string | Promise<string>;",
            "export type BaseStr = string;",
            "export type MapT = { a: Inner };",
            "",
        ].join("\n");
        const aliasesTs = [
            'import type { BaseStr, Inner, MapT } from "./types";',
            "export type Outer = Inner;",
            "export type ObjAlias = object;",
            'export type LookupRes = MapT["a"];',
            "export type CondRes<T> = T extends true ? Inner : number;",
            "export type Left = BaseStr;",
            "export type Right = BaseStr;",
            "export type DiamondStr = Left | Right;",
            "export interface Empty {}",
            "export declare interface DeclEmpty {}",
            "",
        ].join("\n");
        const safeCaller = [
            'import type { ExternalRes } from "third-party-pkg";',
            'import type { CondRes, DeclEmpty, DiamondStr, Empty, LookupRes, ObjAlias, Outer } from "./aliases";',
            'import { load } from "./api";',
            "export function retOuter(): Outer { return load(); }",
            "export function varOuter() { const v: Outer = load(); return v; }",
            "export function retExt(): ExternalRes { return load(); }",
            "export function varEmpty() { const e: Empty = load(); const d: DeclEmpty = load(); return [e, d]; }",
            "export function varObj() { const o: ObjAlias = load(); return o; }",
            "export function varComplex() { const l: LookupRes = load(); const c: CondRes<true> = load(); return [l, c]; }",
            "export function varDiamond() { const s: DiamondStr = load(); return s; }",
            "",
        ].join("\n");
        const aliasChecks = await breaksIn(
            { "src/types.ts": typesTs, "src/aliases.ts": aliasesTs, "src/api.ts": apiBefore, "src/use.ts": safeCaller },
            "src/api.ts",
            apiBefore.replace(
                'export function load(): string { return "ok"; }',
                'export async function load(): Promise<string> { return "ok"; }',
            ),
        );
        for (const ln of ["L4", "L5", "L6", "L7", "L8", "L9"]) {
            assert.ok(
                !aliasChecks.some((b) => b.includes(`src/use.ts:${ln}`)),
                `safe Promise/object/ambient/complex type at ${ln} must NOT warn, got: ${JSON.stringify(aliasChecks)}`,
            );
        }
        assert.ok(
            aliasChecks.some((b) => /load has to be awaited/.test(b) && b.includes("src/use.ts:L10")),
            `non-Promise diamond union at L10 must still warn, got: ${JSON.stringify(aliasChecks)}`,
        );
    });
});

describe("Wave 5 Drift Engine D4: Field rename and struct/interface shape checks", () => {
    test("TS optional interface field rename flags fresh object literals while allowing spread and index signatures", async () => {
        const apiBefore = [
            "export interface Opts { foo?: string; keep?: number; }",
            "export interface OpenOpts { foo?: string; [k: string]: unknown; }",
            "export function run(_o: Opts): void {}",
            "export class Point { x: number = 0; y: number = 0; }",
            "",
        ].join("\n");
        const caller = [
            'import { run } from "./api";',
            'import type { OpenOpts, Opts, Point } from "./api";',
            'export const a: Opts = { foo: "a" };',
            'export const b = { foo: "a" } satisfies Opts;',
            'export function mk(): Opts { return { foo: "a" }; }',
            'export function callDirect() { run({ foo: "a" }); }',
            'export function withSpread(base: Opts): Opts { return { ...base, foo: "a" }; }',
            'export const openLit: OpenOpts = { foo: "a" };',
            "export const pt: Point = { x: 1, y: 2 };",
            "",
        ].join("\n");

        const optBreaks = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace("export interface Opts { foo?: string;", "export interface Opts { foo2?: string;"),
        );
        for (const ln of ["L3", "L4", "L5", "L6"]) {
            assert.ok(
                optBreaks.some((b) => b.includes(`src/use.ts:${ln}`)),
                `expected TS fresh literal excess-property break at ${ln}, got: ${JSON.stringify(optBreaks)}`,
            );
        }
        assert.ok(
            !optBreaks.some((b) => b.includes("src/use.ts:L7")),
            `spread object literal on L7 must NOT warn, got: ${JSON.stringify(optBreaks)}`,
        );

        // Index signature interface must NOT warn on fresh literal, while still catching expectTypeOf lookup breaks.
        const openBreaks = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace(
                "export interface OpenOpts { foo?: string;",
                "export interface OpenOpts { foo2?: string;",
            ),
        );
        assert.deepEqual(openBreaks, []);

        const recBefore = "export interface Bag extends Record<string, unknown> { email?: string }\n";
        const recCaller = [
            'import type { Bag } from "./api";',
            "declare function expectTypeOf<T>(): { toEqualTypeOf<U>(): void };",
            'export const bag: Bag = { email: "a@b.c" };',
            'expectTypeOf<Bag["email"]>().toEqualTypeOf<string | undefined>();',
            "",
        ].join("\n");
        const recBreaks = await breaksIn(
            { "src/api.ts": recBefore, "src/use.ts": recCaller },
            "src/api.ts",
            recBefore.replace("email?: string", "emailRenamed?: string"),
        );
        assert.ok(
            recBreaks.some((b) => /Bag\.email is gone -> src\/use\.ts:L4/.test(b)),
            `expected lookup break on L4 for Record-extending interface, got: ${JSON.stringify(recBreaks)}`,
        );
        assert.ok(
            !recBreaks.some((b) => b.includes("src/use.ts:L3")),
            `fresh literal on Record-extending interface at L3 must NOT warn, got: ${JSON.stringify(recBreaks)}`,
        );

        // 0-FA guard: local `function create(c: Opts)` must NOT collide with `otherLib.create({ foo: "a" })`,
        // and spread args before target index must NOT shift positional matching.
        const receiverCaller = [
            'import type { Opts } from "./api";',
            "declare const otherLib: { create(x: { foo: string }): void };",
            "function create(_c: Opts): void {}",
            "function takeSecond(_a: number, _c: Opts): void {}",
            'export function callOther(args: [number, Opts]) { otherLib.create({ foo: "a" }); takeSecond(...args, { foo: "a" } as never); }',
            'export function callOwn() { create({ foo: "a" }); }',
            "",
        ].join("\n");
        const receiverBreaks = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": receiverCaller },
            "src/api.ts",
            apiBefore.replace("export interface Opts { foo?: string;", "export interface Opts { foo2?: string;"),
        );
        assert.ok(
            !receiverBreaks.some((b) => b.includes("src/use.ts:L5")),
            `otherLib.create(...) and spread-shifted arg on L5 must NOT warn, got: ${JSON.stringify(receiverBreaks)}`,
        );
        assert.ok(
            receiverBreaks.some((b) => b.includes("src/use.ts:L6")),
            `bare local create({ foo: "a" }) on L6 must still warn, got: ${JSON.stringify(receiverBreaks)}`,
        );

        // TS class field rename flags structural literal typed as class.
        const clsBreaks = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace("x: number = 0;", "xCoord: number = 0;"),
        );
        assert.ok(
            clsBreaks.some((b) => /Point\.x is gone/.test(b) && b.includes("src/use.ts:L9")),
            `expected TS class structural literal break on L9, got: ${JSON.stringify(clsBreaks)}`,
        );
    });

    test("Rust struct_pattern catches renamed fields and exhaustive missing fields while respecting `..`", async () => {
        const cargo = '[package]\nname = "demo"\nversion = "0.1.0"\n';
        const libRs = "pub mod api;\npub mod caller;\n";
        const apiBefore = "pub struct Cfg { pub old_f: usize, pub keep: usize }\n";
        const callerRs = [
            "use crate::api::Cfg;",
            "pub fn pat_rest(c: Cfg) -> usize {",
            "    let Cfg { old_f, .. } = c;",
            "    old_f",
            "}",
            "pub fn pat_full(c: Cfg) -> usize {",
            "    let Cfg { old_f, keep } = c;",
            "    old_f + keep",
            "}",
            "",
        ].join("\n");

        const renameBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": libRs, "src/api.rs": apiBefore, "src/caller.rs": callerRs },
            "src/api.rs",
            apiBefore.replace("pub old_f: usize", "pub new_f: usize"),
        );
        assert.ok(
            renameBreaks.some((b) => /Cfg\.old_f is gone/.test(b) && b.includes("src/caller.rs:L3")),
            `expected Rust struct_pattern rename break on L3, got: ${JSON.stringify(renameBreaks)}`,
        );

        const addFieldBreaks = await breaksIn(
            { "Cargo.toml": cargo, "src/lib.rs": libRs, "src/api.rs": apiBefore, "src/caller.rs": callerRs },
            "src/api.rs",
            "pub struct Cfg { pub old_f: usize, pub keep: usize, pub extra: usize }\n",
        );
        assert.ok(
            addFieldBreaks.some((b) => /Cfg needs `extra`/.test(b) && b.includes("src/caller.rs:L7")),
            `expected exhaustive struct_pattern missing field break on L7, got: ${JSON.stringify(addFieldBreaks)}`,
        );
        assert.ok(
            !addFieldBreaks.some((b) => b.includes("src/caller.rs:L3")),
            `struct_pattern with \`..\` on L3 must NOT warn on added field, got: ${JSON.stringify(addFieldBreaks)}`,
        );
    });
});

describe("Wave 5 Drift Engine D5: Python keyword-arg retypes, bytes literals, and stdlib base classes", () => {
    test("Python namedArgs retype, bytes literal, and Generic/ABC/Exception method removal with 0-FA controls", async () => {
        const apiBefore = [
            "import typing as t",
            "from abc import ABC",
            'T = t.TypeVar("T")',
            "def connect(timeout: int = 5) -> None:",
            "    pass",
            "def send(data: bytes) -> None:",
            "    pass",
            "class Box(t.Generic[T]):",
            "    def reset(self) -> None:",
            "        pass",
            "class CustomError(Exception):",
            "    def code(self) -> int:",
            "        return 1",
            "    def with_traceback(self, tb):",
            "        return super().with_traceback(tb)",
            "class Service(ABC):",
            "    def stop(self) -> None:",
            "        pass",
            "",
        ].join("\n");
        const caller = [
            "from api import Box, CustomError, Service, connect, send",
            "connect(timeout=10)",
            'connect(timeout="5")',
            'send(b"hi")',
            'send(data=b"ok")',
            "box = Box()",
            "box.reset()",
            "err = CustomError()",
            "err.code()",
            "err.with_traceback(None)",
            "svc = Service()",
            "svc.stop()",
            "",
        ].join("\n");

        const kwBreaks = await breaksIn(
            { "api.py": apiBefore, "use.py": caller },
            "api.py",
            apiBefore.replace("def connect(timeout: int = 5)", 'def connect(timeout: str = "5")'),
        );
        assert.ok(
            kwBreaks.some((b) => /connect takes str for `timeout`, not int/.test(b) && b.includes("use.py:L2")),
            `expected keyword-arg retype break on L2, got: ${JSON.stringify(kwBreaks)}`,
        );
        assert.ok(
            !kwBreaks.some((b) => b.includes("use.py:L3")),
            `already-str kwarg on L3 must NOT warn, got: ${JSON.stringify(kwBreaks)}`,
        );

        // Widening `int` -> `int | str` -> 0 FA.
        const widenSafe = await breaksIn(
            { "api.py": apiBefore, "use.py": caller },
            "api.py",
            apiBefore.replace("def connect(timeout: int = 5)", "def connect(timeout: int | str = 5)"),
        );
        assert.deepEqual(widenSafe, []);

        // `bytes` literal -> `int`
        const bytesBreaks = await breaksIn(
            { "api.py": apiBefore, "use.py": caller },
            "api.py",
            apiBefore.replace("def send(data: bytes)", "def send(data: int)"),
        );
        assert.ok(
            bytesBreaks.some((b) => /send takes int for `data`, not bytes/.test(b) && b.includes("use.py:L4")),
            `expected positional bytes break on L4, got: ${JSON.stringify(bytesBreaks)}`,
        );
        assert.ok(
            bytesBreaks.some((b) => /send takes int for `data`, not bytes/.test(b) && b.includes("use.py:L5")),
            `expected keyword bytes break on L5, got: ${JSON.stringify(bytesBreaks)}`,
        );

        // Removing method from Generic[T], Exception, and ABC subclasses warns.
        const genericBreaks = await breaksIn(
            { "api.py": apiBefore, "use.py": caller },
            "api.py",
            apiBefore.replace("    def reset(self) -> None:\n        pass\n", "    pass\n"),
        );
        assert.ok(
            genericBreaks.some((b) => /Box\.reset is gone -> use\.py:L7/.test(b)),
            `expected Generic subclass removal break, got: ${JSON.stringify(genericBreaks)}`,
        );

        const excBreaks = await breaksIn(
            { "api.py": apiBefore, "use.py": caller },
            "api.py",
            apiBefore.replace("    def code(self) -> int:\n        return 1\n", ""),
        );
        assert.ok(
            excBreaks.some((b) => /CustomError\.code is gone -> use\.py:L9/.test(b)),
            `expected Exception subclass removal break, got: ${JSON.stringify(excBreaks)}`,
        );

        // Negative control: removing override of built-in `Exception.with_traceback` must NOT warn (still inherited!).
        const excBuiltinSafe = await breaksIn(
            { "api.py": apiBefore, "use.py": caller },
            "api.py",
            apiBefore.replace("    def with_traceback(self, tb):\n        return super().with_traceback(tb)\n", ""),
        );
        assert.deepEqual(excBuiltinSafe, []);

        const abcBreaks = await breaksIn(
            { "api.py": apiBefore, "use.py": caller },
            "api.py",
            apiBefore.replace("    def stop(self) -> None:\n        pass\n", "    pass\n"),
        );
        assert.ok(
            abcBreaks.some((b) => /Service\.stop is gone -> use\.py:L12/.test(b)),
            `expected ABC subclass removal break, got: ${JSON.stringify(abcBreaks)}`,
        );
    });
});

describe("Wave 5 Drift Engine D6: Callback param types, optional reorder, and TS factory-typed callables", () => {
    test("Go callback parameter type/order checks warn on mismatch and stay clean on compatible edits", async () => {
        const routerGo = [
            "package demo",
            "type Handler func(string, int) error",
            "func Register(h Handler) {}",
            "func UseFn(fn func(string, int) error) {}",
            "",
        ].join("\n");
        const handlersBefore = ["package demo", "func Handle(name string, count int) error { return nil }", ""].join(
            "\n",
        );
        const callerGo = ["package demo", "func Setup() {", "    Register(Handle)", "    UseFn(Handle)", "}", ""].join(
            "\n",
        );

        const reorderBreaks = await breaksIn(
            { "go.mod": "module demo\n", "router.go": routerGo, "handlers.go": handlersBefore, "setup.go": callerGo },
            "handlers.go",
            handlersBefore.replace("func Handle(name string, count int)", "func Handle(count int, name string)"),
        );
        assert.ok(
            reorderBreaks.some(
                (b) => /Handle takes int for parameter 1, not string/.test(b) && b.includes("setup.go:L3"),
            ),
            `expected named-alias callback break on L3, got: ${JSON.stringify(reorderBreaks)}`,
        );
        assert.ok(
            reorderBreaks.some(
                (b) => /Handle takes int for parameter 1, not string/.test(b) && b.includes("setup.go:L4"),
            ),
            `expected inline func-type callback break on L4, got: ${JSON.stringify(reorderBreaks)}`,
        );

        // Harmless parameter rename with identical types -> 0 FA.
        const renameSafe = await breaksIn(
            { "go.mod": "module demo\n", "router.go": routerGo, "handlers.go": handlersBefore, "setup.go": callerGo },
            "handlers.go",
            handlersBefore.replace("func Handle(name string, count int)", "func Handle(label string, limit int)"),
        );
        assert.deepEqual(renameSafe, []);
    });

    test("TS optional parameter reorder across 1-arg call and factory-typed callable consts", async () => {
        const apiBefore = [
            "export function optFn(a?: string, b?: number): void {}",
            "export type ParseFn = (s: string, n: number) => boolean;",
            "function makeParser(): any { return () => true; }",
            "export const parse: (s: string, n: number) => boolean = makeParser();",
            "export const parseAliased: ParseFn = makeParser();",
            "",
        ].join("\n");
        const caller = [
            'import { optFn, parse, parseAliased } from "./api";',
            'optFn("hi");',
            'export const ok1: boolean = parse("a", 1);',
            'export const ok2: boolean = parseAliased("a", 1);',
            "",
        ].join("\n");

        // Swapping optional params `(a?, b?)` -> `(b?, a?)` breaks 1-arg caller `optFn("hi")`.
        const optReorder = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace("optFn(a?: string, b?: number)", "optFn(b?: number, a?: string)"),
        );
        assert.ok(
            optReorder.some((b) => /optFn takes `b` where it took `a` -> src\/use\.ts:L2/.test(b)),
            `expected optional reorder break on L2, got: ${JSON.stringify(optReorder)}`,
        );

        // Harmlessly appending an optional parameter -> 0 FA.
        const appendOptSafe = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace("optFn(a?: string, b?: number)", "optFn(a?: string, b?: number, c?: boolean)"),
        );
        assert.deepEqual(appendOptSafe, []);

        // Factory-typed `const parse: (s: string, n: number) => boolean = makeParser()` reordered.
        const factoryReorder = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace(
                "export const parse: (s: string, n: number) => boolean = makeParser();",
                "export const parse: (n: number, s: string) => boolean = makeParser();",
            ),
        );
        assert.ok(
            factoryReorder.some((b) => /parse takes `n` where it took `s` -> src\/use\.ts:L3/.test(b)),
            `expected factory-typed const reorder break on L3, got: ${JSON.stringify(factoryReorder)}`,
        );

        // Factory-typed `const parse` converted to async (`=> Promise<boolean>`).
        const factoryAsync = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace(
                "export const parse: (s: string, n: number) => boolean = makeParser();",
                "export const parse: (s: string, n: number) => Promise<boolean> = makeParser();",
            ),
        );
        assert.ok(
            factoryAsync.some((b) => /parse has to be awaited -> src\/use\.ts:L3/.test(b)),
            `expected factory-typed const async break on L3, got: ${JSON.stringify(factoryAsync)}`,
        );

        // Factory-typed `const parseAliased: ParseFn = makeParser()` when `ParseFn` type alias changes.
        const aliasFactory = await breaksIn(
            { "src/api.ts": apiBefore, "src/use.ts": caller },
            "src/api.ts",
            apiBefore.replace(
                "export type ParseFn = (s: string, n: number) => boolean;",
                "export type ParseFn = (n: number, s: string) => boolean;",
            ),
        );
        assert.ok(
            aliasFactory.some((b) => /parseAliased takes `n` where it took `s` -> src\/use\.ts:L4/.test(b)),
            `expected type-alias factory-typed const reorder break on L4, got: ${JSON.stringify(aliasFactory)}`,
        );
    });
});
