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
    const root = mkdtempSync(join(tmpdir(), "plexer-w6b-drift-"));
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

describe("Wave 6B Track 3: Cross-file resolution & evaluator integration", () => {
    test("cross-file TS type aliases resolve without false alarms and catch real breaks", async () => {
        const files = {
            "src/types.ts": "export type UserId = string;\nexport type NumId = number;\n",
            "src/api.ts": [
                'import type { UserId, NumId } from "./types";',
                "export function lookup(id: UserId): string { return id; }",
                "export function check(id: string): string { return id; }",
                "",
            ].join("\n"),
            "src/caller.ts": [
                'import { lookup, check } from "./api";',
                'export const a = lookup("u1");',
                'export const b = check("u2");',
                "",
            ].join("\n"),
        };

        // Negative: refactoring `string` -> imported `UserId` alias (= `string`) must NOT false-alarm.
        const harmless = await breaksIn(
            files,
            "src/api.ts",
            files["src/api.ts"].replace("check(id: string)", "check(id: UserId)"),
        );
        assert.deepEqual(harmless, []);

        // Positive: changing `id: UserId` (= `string`) -> `id: NumId` (= `number`) catches caller passing `"u1"`.
        const broken = await breaksIn(
            files,
            "src/api.ts",
            files["src/api.ts"].replace("lookup(id: UserId)", "lookup(id: NumId)"),
        );
        assert.ok(
            broken.some((b) => /lookup.*src\/caller\.ts:L2/.test(b)),
            `expected cross-file alias break, got: ${JSON.stringify(broken)}`,
        );
    });

    test("cross-file shape-fit resolves imported TS base interfaces for required & removed properties", async () => {
        const files = {
            "src/base.ts": "export interface BaseOpts {\n  id: string;\n  legacy?: number;\n}\n",
            "src/api.ts": [
                'import type { BaseOpts } from "./base";',
                "export interface Opts extends BaseOpts {",
                "  name: string;",
                "}",
                "export function create(o: Opts): void {}",
                "",
            ].join("\n"),
            "src/caller.ts": [
                'import { create, type Opts } from "./api";',
                'const ok: Opts = { id: "1", name: "a" };',
                'create({ id: "1", name: "a", legacy: 5 });',
                "export function withSpread(base: Opts) { create({ ...base }); }",
                "",
            ].join("\n"),
        };

        // Positive: adding required `role: string` to `Opts` (which extends imported `BaseOpts`) catches `ok` & `create(...)`
        // while NOT flagging `withSpread` (`{ ...base }`).
        const addedReq = await breaksIn(
            files,
            "src/api.ts",
            files["src/api.ts"].replace("  name: string;\n", "  name: string;\n  role: string;\n"),
        );
        assert.ok(
            addedReq.some((b) => /src\/caller\.ts:L2/.test(b)) && addedReq.some((b) => /src\/caller\.ts:L3/.test(b)),
            `expected imported-base required prop breaks on L2 and L3, got: ${JSON.stringify(addedReq)}`,
        );
        assert.ok(
            !addedReq.some((b) => /L4/.test(b)),
            `spread literal must not false-alarm: ${JSON.stringify(addedReq)}`,
        );

        // Negative: adding optional property `tag?: string` breaks nothing.
        const addedOpt = await breaksIn(
            files,
            "src/api.ts",
            files["src/api.ts"].replace("  name: string;\n", "  name: string;\n  tag?: string;\n"),
        );
        assert.deepEqual(addedOpt, []);
    });

    test("cross-file evaluator fallback catches argument type mismatch from cross-file return/field while ignoring unknown/any", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
            "src/lib.rs": "pub mod factory;\npub mod api;\npub mod caller;\n",
            "src/factory.rs": [
                "pub struct Config { pub port: u16 }",
                "pub struct Token { pub raw: String }",
                "pub fn make_config() -> Config { Config { port: 80 } }",
                "",
            ].join("\n"),
            "src/api.rs": [
                "use crate::factory::{Config, Token};",
                "pub fn apply(cfg: Config) -> u16 { cfg.port }",
                "pub fn keep<T>(x: T) -> T { x }",
                "",
            ].join("\n"),
            "src/caller.rs": [
                "use crate::factory::make_config;",
                "use crate::api::{apply, keep};",
                "pub fn run() {",
                "    let c = make_config();",
                "    let _ = apply(c);",
                "    let _ = keep(42);",
                "}",
                "",
            ].join("\n"),
        };

        // Positive: changing `apply(cfg: Config)` -> `apply(cfg: Token)` catches `apply(c)` where `c` came from cross-file `make_config()`.
        const broken = await breaksIn(
            files,
            "src/api.rs",
            files["src/api.rs"].replace(
                "pub fn apply(cfg: Config) -> u16 { cfg.port }",
                "pub fn apply(cfg: Token) -> u16 { 0 }",
            ),
        );
        assert.ok(
            broken.some((b) => /apply.*src\/caller\.rs:L5/.test(b)),
            `expected evaluator-resolved arg mismatch on L5, got: ${JSON.stringify(broken)}`,
        );

        // Negative: widening to generic `T` must NOT false-alarm.
        const widened = await breaksIn(
            files,
            "src/api.rs",
            files["src/api.rs"].replace(
                "pub fn apply(cfg: Config) -> u16 { cfg.port }",
                "pub fn apply<T>(_cfg: T) -> u16 { 0 }",
            ),
        );
        assert.deepEqual(widened, []);
    });

    test("cross-file ts-fit resolves imported interfaces for union widening and callback alias assignments", async () => {
        const files = {
            "src/models.ts": [
                "export interface OkResult { data: string; }",
                "export interface ErrResult { error: string; }",
                "export type Handler = (x: string) => number;",
                "",
            ].join("\n"),
            "src/api.ts": [
                'import type { OkResult, ErrResult } from "./models";',
                'export function load(): OkResult { return { data: "ok" }; }',
                "export function parse(s: string): number { return s.length; }",
                "",
            ].join("\n"),
            "src/caller.ts": [
                'import type { Handler } from "./models";',
                'import { load, parse } from "./api";',
                "export const h: Handler = parse;",
                "export function run() {",
                "  const res = load();",
                "  return res.data;",
                "}",
                "export function safeRun() {",
                "  const res = load();",
                '  return "data" in res ? res.data : "";',
                "}",
                "",
            ].join("\n"),
        };

        // Positive 1: return type widens `OkResult` -> `OkResult | ErrResult` (both imported from `models.ts`):
        // catches unguarded `res.data` in `run()`, does NOT flag guarded `safeRun()`.
        const widened = await breaksIn(
            files,
            "src/api.ts",
            files["src/api.ts"].replace(
                "export function load(): OkResult",
                "export function load(): OkResult | ErrResult",
            ),
        );
        assert.ok(
            widened.some((b) => /load.*src\/caller\.ts:L5/.test(b)),
            `expected cross-file union widening break on L5, got: ${JSON.stringify(widened)}`,
        );
        assert.ok(!widened.some((b) => /L9/.test(b)), `narrowed use must not false-alarm: ${JSON.stringify(widened)}`);

        // Positive 2: `parse(s: string): number` -> `parse(s: number): number` breaks `const h: Handler = parse`
        // where `Handler` is imported from `models.ts`.
        const cbBroken = await breaksIn(
            files,
            "src/api.ts",
            files["src/api.ts"].replace(
                "export function parse(s: string): number { return s.length; }",
                "export function parse(s: number): number { return s; }",
            ),
        );
        assert.ok(
            cbBroken.some((b) => /parse.*src\/caller\.ts:L3/.test(b)),
            `expected cross-file callback alias break on L3, got: ${JSON.stringify(cbBroken)}`,
        );
    });
});

describe("Wave 6B Track 3: Bounded 2-hop re-export / barrel propagation", () => {
    test("propagates signature and type-alias changes through 2-hop TS barrels to downstream callers", async () => {
        const files = {
            "src/core.ts": [
                "export interface InternalCfg { host: string; }",
                "export function connect(host: string): void {}",
                "",
            ].join("\n"),
            "src/mid.ts": [
                'export { connect as dial } from "./core";',
                'import type { InternalCfg } from "./core";',
                "export type PublicCfg = InternalCfg;",
                "",
            ].join("\n"),
            "src/index.ts": ['export * from "./mid";', ""].join("\n"),
            "src/app.ts": [
                'import { dial, type PublicCfg } from "./index";',
                'dial("localhost");',
                'export const cfg: PublicCfg = { host: "localhost" };',
                "",
            ].join("\n"),
        };

        // Positive 1: adding required param to `connect` in `core.ts` propagates through `mid.ts` (`as dial`) -> `index.ts` (`export *`) -> `app.ts`.
        const fnBroken = await breaksIn(
            files,
            "src/core.ts",
            files["src/core.ts"].replace("connect(host: string)", "connect(host: string, port: number)"),
        );
        assert.ok(
            fnBroken.some((b) => /connect.*src\/app\.ts:L2/.test(b)),
            `expected 2-hop barrel call break in app.ts:L2, got: ${JSON.stringify(fnBroken)}`,
        );

        // Positive 2: adding required property to `InternalCfg` propagates through barrel alias `PublicCfg` -> `app.ts`.
        const typeBroken = await breaksIn(
            files,
            "src/core.ts",
            files["src/core.ts"].replace("{ host: string; }", "{ host: string; port: number; }"),
        );
        assert.ok(
            typeBroken.some((b) => /src\/app\.ts:L3/.test(b)),
            `expected barrel-aliased type break in app.ts:L3, got: ${JSON.stringify(typeBroken)}`,
        );

        // Negative: adding optional param and optional prop breaks nothing.
        const safe = await breaksIn(
            files,
            "src/core.ts",
            "export interface InternalCfg { host: string; port?: number; }\nexport function connect(host: string, port?: number): void {}\n",
        );
        assert.deepEqual(safe, []);
    });
});

describe("Wave 6B Track 3: High-precision Rust break classes", () => {
    test("Rust (a): enum tuple-variant payload arity/type/kind changes catch constructors & match arms, respect `..`", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
            "src/lib.rs": "pub mod msg;\npub mod user;\n",
            "src/msg.rs": ["pub enum Msg {", "    Ping(u32),", "    Pair(u32, String),", "    Quit,", "}", ""].join(
                "\n",
            ),
            "src/user.rs": [
                "use crate::msg::Msg;",
                "pub fn make() -> Msg { Msg::Ping(1) }",
                "pub fn handle(m: Msg) {",
                "    match m {",
                "        Msg::Ping(a) => { let _ = a; }",
                "        Msg::Pair(a, ..) => { let _ = a; }",
                "        Msg::Quit => {}",
                "    }",
                "}",
                "",
            ].join("\n"),
        };

        // Positive 1: `Ping(u32)` -> `Ping(u32, bool)` breaks constructor L2 and match arm L5.
        const arity = await breaksIn(
            files,
            "src/msg.rs",
            files["src/msg.rs"].replace("Ping(u32),", "Ping(u32, bool),"),
        );
        assert.ok(
            arity.some((b) => /Msg::Ping.*src\/user\.rs:L2/.test(b)) &&
                arity.some((b) => /Msg::Ping.*src\/user\.rs:L5/.test(b)),
            `expected enum tuple arity breaks on L2 and L5, got: ${JSON.stringify(arity)}`,
        );

        // Positive 2: `Ping(u32)` -> `Ping(String)` breaks constructor L2 passing integer `1`.
        const payloadType = await breaksIn(
            files,
            "src/msg.rs",
            files["src/msg.rs"].replace("Ping(u32),", "Ping(String),"),
        );
        assert.ok(
            payloadType.some((b) => /Msg::Ping.*src\/user\.rs:L2/.test(b)),
            `expected enum payload type break on L2, got: ${JSON.stringify(payloadType)}`,
        );

        // Positive 3: `Quit` -> `Quit(u32)` breaks unit match arm L7.
        const unitToTuple = await breaksIn(files, "src/msg.rs", files["src/msg.rs"].replace("Quit,", "Quit(u32),"));
        assert.ok(
            unitToTuple.some((b) => /Msg::Quit.*src\/user\.rs:L7/.test(b)),
            `expected unit->tuple break on L7, got: ${JSON.stringify(unitToTuple)}`,
        );

        // Negative: adding 3rd field to `Pair(u32, String)` -> `Pair(u32, String, bool)` does NOT break `Msg::Pair(a, ..)`!
        const restSafe = await breaksIn(
            files,
            "src/msg.rs",
            files["src/msg.rs"].replace("Pair(u32, String),", "Pair(u32, String, bool),"),
        );
        assert.deepEqual(restSafe, []);
    });

    test("Rust (b): trait method signature & return-type changes break external impl Trait for Struct", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
            "src/lib.rs": "pub mod traits;\npub mod impls;\n",
            "src/traits.rs": [
                "pub trait Runner {",
                "    fn run(&self, x: u32) -> String;",
                "    fn label(&self) -> String { String::new() }",
                "}",
                "",
            ].join("\n"),
            "src/impls.rs": [
                "use crate::traits::Runner;",
                "pub struct Worker;",
                "impl Runner for Worker {",
                '    fn run(&self, x: u32) -> String { format!("{}", x) }',
                "}",
                "",
            ].join("\n"),
        };

        // Positive 1: changing param count `fn run(&self, x: u32)` -> `fn run(&self, x: u32, flag: bool)`.
        const arity = await breaksIn(
            files,
            "src/traits.rs",
            files["src/traits.rs"].replace(
                "fn run(&self, x: u32) -> String;",
                "fn run(&self, x: u32, flag: bool) -> String;",
            ),
        );
        assert.ok(
            arity.some((b) => /Worker\.run.*src\/impls\.rs:L4/.test(b)),
            `expected trait impl arity break on L4, got: ${JSON.stringify(arity)}`,
        );

        // Positive 2: changing return type `-> String` -> `-> usize`.
        const ret = await breaksIn(
            files,
            "src/traits.rs",
            files["src/traits.rs"].replace("fn run(&self, x: u32) -> String;", "fn run(&self, x: u32) -> usize;"),
        );
        assert.ok(
            ret.some((b) => /Worker\.run.*src\/impls\.rs:L4/.test(b)),
            `expected trait impl return-type break on L4, got: ${JSON.stringify(ret)}`,
        );

        // Positive 3: changing receiver `&self` -> `&mut self`.
        const recv = await breaksIn(
            files,
            "src/traits.rs",
            files["src/traits.rs"].replace("fn run(&self, x: u32)", "fn run(&mut self, x: u32)"),
        );
        assert.ok(
            recv.some((b) => /Worker\.run.*src\/impls\.rs:L4/.test(b)),
            `expected trait impl receiver break on L4, got: ${JSON.stringify(recv)}`,
        );

        // Negative: changing default method `label` that `Worker` does NOT override breaks nothing.
        const defaultSafe = await breaksIn(
            files,
            "src/traits.rs",
            files["src/traits.rs"].replace(
                "fn label(&self) -> String { String::new() }",
                "fn label(&self) -> usize { 0 }",
            ),
        );
        assert.deepEqual(defaultSafe, []);
    });

    test("Rust (c): added generic trait bounds & turbofish arity catch unimplemented structs while ignoring derived/auto traits", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
            "src/lib.rs": "pub mod api;\npub mod caller;\n",
            "src/api.rs": ["pub struct Holder<T>(pub T);", "pub fn process<T>(_x: T) {}", ""].join("\n"),
            "src/caller.rs": [
                "use crate::api::{Holder, process};",
                "pub struct Plain { pub v: u32 }",
                "#[derive(Clone)]",
                "pub struct Cloneable { pub v: u32 }",
                "pub fn bad_fn(p: Plain) { process(p); }",
                "pub fn ok_fn(c: Cloneable) { process(c); }",
                "pub fn turbo(p: Plain) { process::<Plain>(p); }",
                "pub fn hold(p: Plain) -> Holder<Plain> { Holder(p) }",
                "",
            ].join("\n"),
        };

        // Positive 1: adding `where T: Clone` to `process` breaks `bad_fn(p)` and `turbo(p)` (Plain lacks Clone),
        // but does NOT flag `ok_fn(c)` (Cloneable derives Clone)!
        const fnBound = await breaksIn(
            files,
            "src/api.rs",
            files["src/api.rs"].replace("pub fn process<T>(_x: T) {}", "pub fn process<T>(_x: T) where T: Clone {}"),
        );
        assert.ok(
            fnBound.some((b) => /process.*src\/caller\.rs:L5/.test(b)) &&
                fnBound.some((b) => /process.*src\/caller\.rs:L7/.test(b)),
            `expected generic bound breaks on L5 and L7, got: ${JSON.stringify(fnBound)}`,
        );
        assert.ok(!fnBound.some((b) => /L6/.test(b)), `Cloneable must not false-alarm: ${JSON.stringify(fnBound)}`);

        // Positive 2: adding `T: Clone` to `struct Holder<T>` breaks `Holder<Plain>` on L8.
        const structBound = await breaksIn(
            files,
            "src/api.rs",
            files["src/api.rs"].replace("pub struct Holder<T>(pub T);", "pub struct Holder<T: Clone>(pub T);"),
        );
        assert.ok(
            structBound.some((b) => /Holder.*src\/caller\.rs:L8/.test(b)),
            `expected struct generic bound break on L8, got: ${JSON.stringify(structBound)}`,
        );

        // Positive 3: adding generic param `pub fn process<T, U>(_x: T)` breaks turbofish `process::<Plain>(p)` on L7.
        const turboArity = await breaksIn(
            files,
            "src/api.rs",
            files["src/api.rs"].replace("pub fn process<T>(_x: T) {}", "pub fn process<T, U>(_x: T) {}"),
        );
        assert.ok(
            turboArity.some((b) => /process.*src\/caller\.rs:L7/.test(b)),
            `expected turbofish arity break on L7, got: ${JSON.stringify(turboArity)}`,
        );

        // Negative: adding auto-trait `T: Send` must NOT false-alarm on `Plain`.
        const autoSafe = await breaksIn(
            files,
            "src/api.rs",
            files["src/api.rs"].replace("pub fn process<T>(_x: T) {}", "pub fn process<T: Send>(_x: T) {}"),
        );
        assert.deepEqual(autoSafe, []);
    });

    test("Rust (d): narrowed pub struct field visibility breaks external literals/accesses while respecting pub(crate)/child modules", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "mylib"\nversion = "0.1.0"\n',
            "src/lib.rs": "pub mod cfg;\npub mod sibling;\n",
            "src/cfg.rs": [
                "pub mod child;",
                "pub struct Cfg {",
                "    pub host: String,",
                "    pub port: u16,",
                "}",
                "",
            ].join("\n"),
            "src/cfg/child.rs": ["use super::Cfg;", "pub fn read_child(c: &Cfg) -> u16 { c.port }", ""].join("\n"),
            "src/sibling.rs": [
                "use crate::cfg::Cfg;",
                "pub fn make() -> Cfg { Cfg { host: String::new(), port: 80 } }",
                "pub fn read(c: &Cfg) -> u16 { c.port }",
                "",
            ].join("\n"),
            "tests/ext.rs": ["use mylib::cfg::Cfg;", "fn check(c: &Cfg) -> u16 { c.port }", ""].join("\n"),
        };

        // Positive 1: `pub port: u16` -> `port: u16` (private) breaks `sibling.rs` (literal L2 + access L3) and `tests/ext.rs`,
        // but does NOT break `src/cfg/child.rs` (child submodule sees parent's private items)!
        const privBreaks = await breaksIn(
            files,
            "src/cfg.rs",
            files["src/cfg.rs"].replace("    pub port: u16,", "    port: u16,"),
        );
        assert.ok(
            privBreaks.some((b) => /Cfg\.port is private now.*src\/sibling\.rs:L2/.test(b)) &&
                privBreaks.some((b) => /src\/sibling\.rs:L3/.test(b)) &&
                privBreaks.some((b) => /tests\/ext\.rs:L2/.test(b)),
            `expected private field breaks in sibling & tests, got: ${JSON.stringify(privBreaks)}`,
        );
        assert.ok(
            !privBreaks.some((b) => /child\.rs/.test(b)),
            `child module must not false-alarm: ${JSON.stringify(privBreaks)}`,
        );

        // Positive 2 & Negative: `pub port: u16` -> `pub(crate) port: u16` breaks `tests/ext.rs` (external crate),
        // but does NOT break `src/sibling.rs` or `src/cfg/child.rs` (same crate)!
        const crateBreaks = await breaksIn(
            files,
            "src/cfg.rs",
            files["src/cfg.rs"].replace("    pub port: u16,", "    pub(crate) port: u16,"),
        );
        assert.ok(
            crateBreaks.some((b) => /Cfg\.port is private now.*tests\/ext\.rs:L2/.test(b)),
            `expected pub(crate) break in integration test, got: ${JSON.stringify(crateBreaks)}`,
        );
        assert.ok(
            !crateBreaks.some((b) => /sibling\.rs|child\.rs/.test(b)),
            `same-crate files must not false-alarm on pub(crate): ${JSON.stringify(crateBreaks)}`,
        );
    });

    test("Rust (e): fn -> async fn breaks unawaited callers including return_expression & destructuring while allowing .await & spawn", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
            "src/lib.rs": "pub mod api;\npub mod caller;\n",
            "src/api.rs": ["pub fn fetch() -> (u32, u32) { (1, 2) }", "pub fn count() -> u32 { 5 }", ""].join("\n"),
            "src/caller.rs": [
                "use crate::api::{fetch, count};",
                "pub fn sync_ret() -> u32 { return count(); }",
                "pub fn sync_unpack() -> u32 { let (a, _b) = fetch(); a }",
                "pub async fn ok_await() -> u32 { count().await }",
                "pub fn ok_spawn() { tokio::spawn(count()); }",
                "",
            ].join("\n"),
        };

        const countAsync = await breaksIn(
            files,
            "src/api.rs",
            files["src/api.rs"].replace("pub fn count() -> u32", "pub async fn count() -> u32"),
        );
        assert.ok(
            countAsync.some((b) => /count has to be awaited.*src\/caller\.rs:L2/.test(b)),
            `expected sync return_expression break on L2, got: ${JSON.stringify(countAsync)}`,
        );
        assert.ok(
            !countAsync.some((b) => /L4|L5/.test(b)),
            `awaited/spawned callers must not false-alarm: ${JSON.stringify(countAsync)}`,
        );

        const fetchAsync = await breaksIn(
            files,
            "src/api.rs",
            files["src/api.rs"].replace("pub fn fetch() -> (u32, u32)", "pub async fn fetch() -> (u32, u32)"),
        );
        assert.ok(
            fetchAsync.some((b) => /fetch has to be awaited.*src\/caller\.rs:L3/.test(b)),
            `expected destructuring async break on L3, got: ${JSON.stringify(fetchAsync)}`,
        );
    });
});

describe("Wave 6B Track 3: High-precision Go break classes", () => {
    test("Go (a): interface method signature/return-type changes break structural implementers, ignore param renames", async () => {
        const files = {
            "go.mod": "module example.com/demo\n\ngo 1.22\n",
            "iface.go": ["package demo", "type Handler interface {", "    Serve(path string) error", "}", ""].join(
                "\n",
            ),
            "impl.go": [
                "package demo",
                "type App struct{}",
                "func (App) Serve(path string) error { return nil }",
                "",
            ].join("\n"),
        };

        // Positive: changing return type `error` -> `(int, error)` breaks `App.Serve`.
        const broken = await breaksIn(
            files,
            "iface.go",
            files["iface.go"].replace("Serve(path string) error", "Serve(path string) (int, error)"),
        );
        assert.ok(
            broken.some((b) => /App\.Serve no longer implements Handler\.Serve -> impl\.go:L3/.test(b)),
            `expected Go interface signature break, got: ${JSON.stringify(broken)}`,
        );

        // Negative: renaming param `path` -> `url` breaks nothing in Go.
        const safe = await breaksIn(
            files,
            "iface.go",
            files["iface.go"].replace("Serve(path string) error", "Serve(url string) error"),
        );
        assert.deepEqual(safe, []);
    });

    test("Go (b): exported struct field type changes break struct literals & assignments, ignore untyped int widening & nil", async () => {
        const files = {
            "go.mod": "module example.com/demo\n\ngo 1.22\n",
            "config.go": ["package demo", "type Config struct {", "    Port int", "    Host string", "}", ""].join(
                "\n",
            ),
            "use.go": [
                "package demo",
                "func setup() {",
                '    c := Config{Port: 80, Host: "localhost"}',
                "    c.Port = 90",
                "    _ = c",
                "}",
                "",
            ].join("\n"),
        };

        // Positive: `Port int` -> `Port string` breaks literal L3 and assignment L4.
        const broken = await breaksIn(files, "config.go", files["config.go"].replace("Port int", "Port string"));
        assert.ok(
            broken.some((b) => /Config\.Port.*use\.go:L3/.test(b)) &&
                broken.some((b) => /Config\.Port.*use\.go:L4/.test(b)),
            `expected Go struct field type breaks on L3 and L4, got: ${JSON.stringify(broken)}`,
        );

        // Negative: `Port int` -> `Port int64` (untyped literals `80`/`90` still fit `int64`!).
        const safe = await breaksIn(files, "config.go", files["config.go"].replace("Port int", "Port int64"));
        assert.deepEqual(safe, []);
    });

    test("Go (c): multi-return arity changes including void <-> N break unpack sites while allowing defer/go/bare calls", async () => {
        const files = {
            "go.mod": "module example.com/demo\n\ngo 1.22\n",
            "loader.go": [
                "package demo",
                "func Load() (int, error) { return 1, nil }",
                "func Ping() error { return nil }",
                "",
            ].join("\n"),
            "caller.go": [
                "package demo",
                "func run() {",
                "    n, err := Load()",
                "    _, _ = n, err",
                "    e := Ping()",
                "    _ = e",
                "    defer Ping()",
                "    Ping()",
                "}",
                "",
            ].join("\n"),
        };

        // Positive 1: `Load() (int, error)` -> `Load()` (void) breaks `n, err := Load()` on L3.
        const loadVoid = await breaksIn(
            files,
            "loader.go",
            files["loader.go"].replace("func Load() (int, error) { return 1, nil }", "func Load() {}"),
        );
        assert.ok(
            loadVoid.some((b) => /Load.*caller\.go:L3/.test(b)),
            `expected Go (int,error)->void break on L3, got: ${JSON.stringify(loadVoid)}`,
        );

        // Positive 2 & Negative: `Ping() error` -> `Ping()` breaks `e := Ping()` (L5), NOT `defer Ping()` (L7) or `Ping()` (L8)!
        const pingVoid = await breaksIn(
            files,
            "loader.go",
            files["loader.go"].replace("func Ping() error { return nil }", "func Ping() {}"),
        );
        assert.ok(
            pingVoid.some((b) => /Ping.*caller\.go:L5/.test(b)),
            `expected Go error->void break on L5, got: ${JSON.stringify(pingVoid)}`,
        );
        assert.ok(
            !pingVoid.some((b) => /L7|L8/.test(b)),
            `defer/bare call must not false-alarm: ${JSON.stringify(pingVoid)}`,
        );
    });
});

describe("Wave 6B Track 3: High-precision TypeScript break classes", () => {
    test("TS (a): interface property type narrowing breaks literals, call args, and assignments; widening stays quiet", async () => {
        const files = {
            "src/opts.ts": [
                "export interface Opts {",
                "  val: string | number;",
                "}",
                "export function apply(o: Opts): void {}",
                "",
            ].join("\n"),
            "src/caller.ts": [
                'import { apply, type Opts } from "./opts";',
                "export const bad: Opts = { val: 42 };",
                'export const ok: Opts = { val: "hi" };',
                "apply({ val: 99 });",
                "export function mutate(o: Opts) { o.val = 7; }",
                'export function mutateOk(o: Opts) { o.val = "ok"; }',
                "",
            ].join("\n"),
        };

        // Positive: `string | number` -> `string` breaks L2, L4, L5; does NOT flag L3 or L6!
        const narrowed = await breaksIn(
            files,
            "src/opts.ts",
            files["src/opts.ts"].replace("val: string | number;", "val: string;"),
        );
        assert.ok(
            narrowed.some((b) => /src\/caller\.ts:L2/.test(b)) &&
                narrowed.some((b) => /src\/caller\.ts:L4/.test(b)) &&
                narrowed.some((b) => /src\/caller\.ts:L5/.test(b)),
            `expected narrowed prop breaks on L2, L4, L5, got: ${JSON.stringify(narrowed)}`,
        );
        assert.ok(
            !narrowed.some((b) => /L3|L6/.test(b)),
            `valid string values must not false-alarm: ${JSON.stringify(narrowed)}`,
        );

        // Negative: widening `string | number` -> `string | number | boolean` breaks nothing.
        const widened = await breaksIn(
            files,
            "src/opts.ts",
            files["src/opts.ts"].replace("val: string | number;", "val: string | number | boolean;"),
        );
        assert.deepEqual(widened, []);
    });

    test("TS (b): discriminated-union tag/member removals break literals, === checks, and switch cases", async () => {
        const files = {
            "src/events.ts": [
                'export type Event = { kind: "click"; x: number } | { kind: "scroll"; y: number };',
                'export type Mode = "fast" | "debug";',
                "",
            ].join("\n"),
            "src/caller.ts": [
                'import type { Event, Mode } from "./events";',
                'export const e1: Event = { kind: "scroll", y: 10 };',
                'export const e2: Event = { kind: "click", x: 1 };',
                'export const m: Mode = "debug";',
                "export function handle(e: Event) {",
                '  if (e.kind === "scroll") return 1;',
                "  switch (e.kind) {",
                '    case "scroll": return 2;',
                '    case "click": return 3;',
                "  }",
                "}",
                "",
            ].join("\n"),
        };

        const removed = await breaksIn(
            files,
            "src/events.ts",
            'export type Event = { kind: "click"; x: number };\nexport type Mode = "fast";\n',
        );
        assert.ok(
            removed.some((b) => /src\/caller\.ts:L2/.test(b)) &&
                removed.some((b) => /src\/caller\.ts:L4/.test(b)) &&
                removed.some((b) => /src\/caller\.ts:L6/.test(b)) &&
                removed.some((b) => /src\/caller\.ts:L8/.test(b)),
            `expected discriminated-union removal breaks on L2, L4, L6, L8, got: ${JSON.stringify(removed)}`,
        );
        assert.ok(
            !removed.some((b) => /L3|L9/.test(b)),
            `remaining "click" tag must not false-alarm: ${JSON.stringify(removed)}`,
        );

        // Negative: adding a 3rd variant breaks nothing on these uses.
        const added = await breaksIn(
            files,
            "src/events.ts",
            'export type Event = { kind: "click"; x: number } | { kind: "scroll"; y: number } | { kind: "key"; code: string };\nexport type Mode = "fast" | "debug";\n',
        );
        assert.deepEqual(added, []);
    });

    test("TS (c): readonly added to property breaks direct mutation callers while allowing reads and nested calls", async () => {
        const files = {
            "src/state.ts": ["export interface State {", "  count: number;", "  items: string[];", "}", ""].join("\n"),
            "src/caller.ts": [
                'import type { State } from "./state";',
                "export function inc(s: State) {",
                "  s.count = s.count + 1;",
                "  s.count++;",
                "  return s.count;",
                "}",
                'export function push(s: State) { s.items.push("a"); }',
                "",
            ].join("\n"),
        };

        const broken = await breaksIn(
            files,
            "src/state.ts",
            files["src/state.ts"]
                .replace("  count: number;", "  readonly count: number;")
                .replace("  items: string[];", "  readonly items: string[];"),
        );
        assert.ok(
            broken.some((b) => /State\.count is readonly now.*src\/caller\.ts:L3/.test(b)) &&
                broken.some((b) => /src\/caller\.ts:L4/.test(b)),
            `expected readonly mutation breaks on L3 and L4, got: ${JSON.stringify(broken)}`,
        );
        assert.ok(
            !broken.some((b) => /L5|L7/.test(b)),
            `reads and shallow nested .push must not false-alarm: ${JSON.stringify(broken)}`,
        );
    });

    test("TS (d): export -> export type breaks runtime value callers while ignoring import type & type-only sites", async () => {
        const files = {
            "src/mod.ts": ["class Widget { run() { return 1; } }", "export { Widget };", ""].join("\n"),
            "src/runtime.ts": [
                'import { Widget } from "./mod";',
                "export function make() { return new Widget(); }",
                "",
            ].join("\n"),
            "src/type_only.ts": [
                'import type { Widget } from "./mod";',
                "export function accept(w: Widget): Widget { return w; }",
                "",
            ].join("\n"),
            "src/erased_value_import.ts": [
                'import { Widget } from "./mod";',
                "export function annotate(w: Widget): Widget { return w; }",
                "",
            ].join("\n"),
        };

        const broken = await breaksIn(
            files,
            "src/mod.ts",
            files["src/mod.ts"].replace("export { Widget };", "export type { Widget };"),
        );
        assert.ok(
            broken.some((b) => /Widget is type-only now -> src\/runtime\.ts:L2/.test(b)),
            `expected runtime value break in runtime.ts:L2, got: ${JSON.stringify(broken)}`,
        );
        assert.ok(
            !broken.some((b) => /type_only\.ts|erased_value_import\.ts/.test(b)),
            `type-only callers must not false-alarm: ${JSON.stringify(broken)}`,
        );
    });
});

describe("Wave 6B Track 3: High-precision Python break classes", () => {
    test("Python (a): @dataclass, NamedTuple, and TypedDict field changes break constructors/literals/subscripts safely", async () => {
        const files = {
            "models.py": [
                "from dataclasses import dataclass",
                "from typing import NamedTuple, TypedDict",
                "",
                "@dataclass",
                "class User:",
                "    name: str",
                "    age: int = 0",
                "",
                "class Point(NamedTuple):",
                "    x: int",
                "    y: int",
                "",
                "class Config(TypedDict):",
                "    host: str",
                "    port: int",
                "",
            ].join("\n"),
            "caller.py": [
                "from models import User, Point, Config",
                'u1 = User("alice", 30)',
                'u2 = User(name="bob", age=20)',
                "p = Point(1, 2)",
                'c: Config = {"host": "localhost", "port": 80}',
                'def read_port(cfg: Config) -> int: return cfg["port"]',
                'def with_splat(extra: dict) -> Config: return {"host": "a", **extra}',
                "",
            ].join("\n"),
        };

        // Positive 1: adding required field `email: str` to `@dataclass User` breaks L2 and L3.
        const dcReq = await breaksIn(
            files,
            "models.py",
            files["models.py"].replace(
                "    name: str\n    age: int = 0\n",
                "    name: str\n    email: str\n    age: int = 0\n",
            ),
        );
        assert.ok(
            dcReq.some((b) => /User.*caller\.py:L2/.test(b)) && dcReq.some((b) => /caller\.py:L3/.test(b)),
            `expected dataclass required-field breaks on L2 and L3, got: ${JSON.stringify(dcReq)}`,
        );

        // Negative 1: adding defaulted field `role: str = "user"` to `@dataclass User` breaks nothing!
        const dcOpt = await breaksIn(
            files,
            "models.py",
            files["models.py"].replace("    age: int = 0\n", '    age: int = 0\n    role: str = "user"\n'),
        );
        assert.deepEqual(dcOpt, []);

        // Positive 2: reordering `Point(x, y)` -> `Point(y, x)` breaks positional `Point(1, 2)` on L4.
        const ntReorder = await breaksIn(
            files,
            "models.py",
            files["models.py"].replace("    x: int\n    y: int\n", "    y: int\n    x: int\n"),
        );
        assert.ok(
            ntReorder.some((b) => /Point.*caller\.py:L4/.test(b)),
            `expected NamedTuple reorder break on L4, got: ${JSON.stringify(ntReorder)}`,
        );

        // Positive 3: TypedDict adding required `tls: bool` & removing `port` breaks dict literal L5 and subscript L6,
        // NOT `with_splat` L7!
        const tdBreak = await breaksIn(
            files,
            "models.py",
            files["models.py"].replace("    host: str\n    port: int\n", "    host: str\n    tls: bool\n"),
        );
        assert.ok(
            tdBreak.some((b) => /Config\.port is gone.*caller\.py:L5/.test(b)) &&
                tdBreak.some((b) => /caller\.py:L6/.test(b)),
            `expected TypedDict breaks on L5 and L6, got: ${JSON.stringify(tdBreak)}`,
        );
        assert.ok(!tdBreak.some((b) => /L7/.test(b)), `splat dict must not false-alarm: ${JSON.stringify(tdBreak)}`);
    });

    test("Python (b): positional_separator `/` insertion breaks keyword callers while preserving positional callers", async () => {
        const files = {
            "api.py": ["def connect(host: str, port: int, timeout: float = 5.0) -> bool:", "    return True", ""].join(
                "\n",
            ),
            "caller.py": [
                "from api import connect",
                'a = connect("localhost", port=80)',
                'b = connect("localhost", 80)',
                'c = connect("localhost", 80, timeout=1.0)',
                "",
            ].join("\n"),
        };

        const broken = await breaksIn(
            files,
            "api.py",
            files["api.py"].replace(
                "host: str, port: int, timeout: float = 5.0",
                "host: str, port: int, /, timeout: float = 5.0",
            ),
        );
        assert.ok(
            broken.some((b) => /connect.*positionally only.*caller\.py:L2/.test(b)),
            `expected positional-only keyword break on L2, got: ${JSON.stringify(broken)}`,
        );
        assert.ok(
            !broken.some((b) => /L3|L4/.test(b)),
            `positional callers must not false-alarm: ${JSON.stringify(broken)}`,
        );
    });

    test("Python (c): def -> async def breaks sync callers (binary_operator, sync builtins, typed return) while allowing await & asyncio.run", async () => {
        const files = {
            "api.py": ["def fetch() -> int:", "    return 42", ""].join("\n"),
            "caller.py": [
                "import asyncio",
                "from api import fetch",
                "def bad_add():",
                "    x = fetch()",
                "    return x + 1",
                "def bad_builtin():",
                "    return int(fetch())",
                "def bad_ret() -> int:",
                "    return fetch()",
                "async def ok_await() -> int:",
                "    return await fetch()",
                "def ok_run():",
                "    return asyncio.run(fetch())",
                "def ok_proxy():",
                "    return fetch()",
                "",
            ].join("\n"),
        };

        const broken = await breaksIn(files, "api.py", "async def fetch() -> int:\n    return 42\n");
        assert.ok(
            broken.some((b) => /fetch has to be awaited.*caller\.py:L4/.test(b)) &&
                broken.some((b) => /caller\.py:L7/.test(b)) &&
                broken.some((b) => /caller\.py:L9/.test(b)),
            `expected Python async breaks on L4, L7, L9, got: ${JSON.stringify(broken)}`,
        );
        assert.ok(
            !broken.some((b) => /L11|L13|L15/.test(b)),
            `await, asyncio.run, and unannotated proxy must not false-alarm: ${JSON.stringify(broken)}`,
        );
    });
});

describe("Wave 6B Track 3: Adversarial false-alarm guards & generic/cross-file edges", () => {
    test("generic TS options type resolves removed properties while guarding unknown intersection `& T` and spread", async () => {
        const files = {
            "src/app.ts": [
                "export type AppOptions<E> = { strict?: boolean; basePath?: string };",
                "export type OpenOptions<T> = { strict?: boolean } & T;",
                "export class App<E> {",
                "  constructor(options?: AppOptions<E>) {}",
                "}",
                "export function openRun<T>(opts: OpenOptions<T>) {}",
                "",
            ].join("\n"),
            "src/caller.ts": [
                'import { App, openRun } from "./app";',
                "export const a = new App({ strict: false });",
                'export const b = new App({ basePath: "/v1" });',
                "export const c = new App({ ...({} as any) });",
                "export function d<T>(extra: T) { openRun({ strict: false, ...extra } as any); }",
                "",
            ].join("\n"),
        };

        const broken = await breaksIn(
            files,
            "src/app.ts",
            files["src/app.ts"]
                .replace(
                    "export type AppOptions<E> = { strict?: boolean; basePath?: string };",
                    "export type AppOptions<E> = { basePath?: string };",
                )
                .replace(
                    "export type OpenOptions<T> = { strict?: boolean } & T;",
                    "export type OpenOptions<T> = {} & T;",
                ),
        );
        assert.ok(
            broken.some((b) => /strict.*src\/caller\.ts:L2/.test(b)),
            `expected generic AppOptions<E> removed-prop break on L2, got: ${JSON.stringify(broken)}`,
        );
        assert.ok(
            !broken.some((b) => /L3|L4|L5/.test(b)),
            `valid option, spread, and unknown & T base must not false-alarm: ${JSON.stringify(broken)}`,
        );
    });

    test("cross-file rustStructFieldsIn resolves imported struct fields in separate impl file", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod cfg;\npub mod api;\npub mod use_cfg;\n",
            "src/cfg.rs": "pub struct ServerCfg { pub port: u16 }\n",
            "src/api.rs": "pub fn bind(port: u16) {}\n",
            "src/use_cfg.rs": [
                "use crate::cfg::ServerCfg;",
                "use crate::api::bind;",
                "impl ServerCfg {",
                "    pub fn start(&self) { bind(self.port); }",
                "}",
                "",
            ].join("\n"),
        };

        const broken = await breaksIn(files, "src/api.rs", "pub fn bind(port: String) {}\n");
        assert.ok(
            broken.some((b) => /bind.*src\/use_cfg\.rs:L4/.test(b)),
            `expected cross-file self.port break on L4, got: ${JSON.stringify(broken)}`,
        );
    });

    test("Rust generic pass-through callers break when unbounded `<U>` lacks new trait bound, while bounded `<U: Clone>` / `<U: Copy>` pass", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod util;\npub mod caller;\n",
            "src/util.rs": "pub fn process<T>(val: T) {}\n",
            "src/caller.rs": [
                "use crate::util::process;",
                "pub fn bad_wrap<U>(x: U) { process(x); }",
                "pub fn ok_clone<U: Clone>(x: U) { process(x); }",
                "pub fn ok_copy<U: Copy>(x: U) { process(x); }",
                "",
            ].join("\n"),
        };

        const broken = await breaksIn(files, "src/util.rs", "pub fn process<T: Clone>(val: T) {}\n");
        assert.ok(
            broken.some((b) => /requires `T: Clone`.*src\/caller\.rs:L2/.test(b)),
            `expected unbounded <U> pass-through break on L2, got: ${JSON.stringify(broken)}`,
        );
        assert.ok(
            !broken.some((b) => /L3|L4/.test(b)),
            `bounded <U: Clone> and <U: Copy> must not false-alarm: ${JSON.stringify(broken)}`,
        );
    });

    test("Rust 2-hop `pub use` barrel propagation reaches downstream consumers without false alarms", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod inner;\npub mod mid;\npub use crate::mid::compute;\n",
            "src/inner.rs": "pub fn compute(x: i32) -> i32 { x }\n",
            "src/mid.rs": "pub use crate::inner::compute;\n",
            "src/consumer.rs": ["use crate::compute;", "pub fn run() -> i32 { compute(1) }", ""].join("\n"),
        };

        const broken = await breaksIn(files, "src/inner.rs", "pub fn compute(x: i32, y: i32) -> i32 { x + y }\n");
        assert.ok(
            broken.some((b) => /compute.*src\/consumer\.rs:L2/.test(b)),
            `expected Rust 2-hop pub use break in consumer.rs:L2, got: ${JSON.stringify(broken)}`,
        );
    });

    test("Go interface satisfied via embedded struct & byte/uint8 aliases do not false-alarm", async () => {
        const files = {
            "go.mod": "module example.com/demo\n\ngo 1.22\n",
            "iface.go": ["package demo", "type Writer interface {", "    Write(p []byte) error", "}", ""].join("\n"),
            "impl.go": [
                "package demo",
                "type Base struct{}",
                "func (b *Base) Write(data []uint8) error { return nil }",
                "type Wrapper struct { *Base }",
                "",
            ].join("\n"),
        };

        // Negative 1: `[]byte` <-> `[]uint8` is an exact Go type alias, not a breaking change!
        const aliasEdit = await breaksIn(
            files,
            "iface.go",
            files["iface.go"].replace("Write(p []byte) error", "Write(p []uint8) error"),
        );
        assert.deepEqual(aliasEdit, []);

        // Positive + Negative 2: changing return `error` -> `(int, error)` breaks `Base.Write` (L3),
        // NOT `Wrapper` (L4) which only embeds `*Base`!
        const sigBreak = await breaksIn(
            files,
            "iface.go",
            files["iface.go"].replace("Write(p []byte) error", "Write(p []byte) (int, error)"),
        );
        assert.ok(
            sigBreak.some((b) => /Base\.Write.*impl\.go:L3/.test(b)),
            `expected Base.Write break on L3, got: ${JSON.stringify(sigBreak)}`,
        );
        assert.ok(
            !sigBreak.some((b) => /Wrapper/.test(b)),
            `embedded Wrapper must not false-alarm: ${JSON.stringify(sigBreak)}`,
        );
    });

    test("Rust pub(self) & lib-vs-bin visibility boundaries handle same-crate vs separate compilation units accurately", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod cfg;\npub mod sibling;\npub struct RootCfg { pub secret: u32 }\n",
            "src/cfg.rs": "pub struct Inner { pub x: i32 }\n",
            "src/sibling.rs": [
                "use crate::cfg::Inner;",
                "use crate::RootCfg;",
                "pub fn read(i: Inner, r: RootCfg) -> i32 { i.x + r.secret as i32 }",
                "",
            ].join("\n"),
            "src/main.rs": [
                "use demo::RootCfg;",
                "fn main() { let r = RootCfg { secret: 1 }; let _ = r.secret; }",
                "",
            ].join("\n"),
        };

        // `pub x` -> `pub(self) x` breaks sibling.rs.
        const pubSelf = await breaksIn(files, "src/cfg.rs", "pub struct Inner { pub(self) x: i32 }\n");
        assert.ok(
            pubSelf.some((b) => /Inner\.x is private now.*src\/sibling\.rs:L3/.test(b)),
            `expected pub(self) break in sibling.rs:L3, got: ${JSON.stringify(pubSelf)}`,
        );

        // `pub secret` -> private `secret` in `src/lib.rs`: child module `src/sibling.rs` CAN still see it,
        // while separate bin crate `src/main.rs` CANNOT!
        const libPriv = await breaksIn(
            files,
            "src/lib.rs",
            files["src/lib.rs"].replace("pub secret: u32", "secret: u32"),
        );
        assert.ok(
            libPriv.some((b) => /RootCfg\.secret is private now.*src\/main\.rs:L2/.test(b)),
            `expected lib->bin private field break in main.rs:L2, got: ${JSON.stringify(libPriv)}`,
        );
        assert.ok(
            !libPriv.some((b) => /src\/sibling\.rs/.test(b)),
            `child module src/sibling.rs must still access src/lib.rs private field: ${JSON.stringify(libPriv)}`,
        );
    });

    test("Rust enum struct-variant changes, Result->T `?` operator, TS interface export-type, Python @dataclass(init=False), and Go untyped literals", async () => {
        // 1. Rust enum struct-variant field added/removed & Result->T breaking `?`
        const rustFiles = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod api;\npub mod caller;\n",
            "src/api.rs": [
                "pub enum Event { Click { x: i32, y: i32 } }",
                "pub fn fetch() -> Result<i32, String> { Ok(1) }",
                "",
            ].join("\n"),
            "src/caller.rs": [
                "use crate::api::{Event, fetch};",
                "pub fn make() -> Event { Event::Click { x: 1, y: 2 } }",
                "pub fn handle(e: Event) -> i32 {",
                "    match e { Event::Click { x, y } => x + y }",
                "}",
                "pub fn run() -> Result<i32, String> {",
                "    let v = fetch()?;",
                "    Ok(v)",
                "}",
                "",
            ].join("\n"),
        };
        const rustBroken = await breaksIn(
            rustFiles,
            "src/api.rs",
            ["pub enum Event { Click { x: i32, z: i32 } }", "pub fn fetch() -> i32 { 1 }", ""].join("\n"),
        );
        assert.ok(
            rustBroken.some((b) =>
                /Event::Click\.y is gone.*src\/caller\.ts|Event::Click\.y is gone.*src\/caller\.rs:L2/.test(b),
            ) &&
                rustBroken.some((b) => /Event::Click needs `z`.*src\/caller\.rs:L2/.test(b)) &&
                rustBroken.some((b) => /Event::Click\.y is gone.*src\/caller\.rs:L4/.test(b)) &&
                rustBroken.some((b) => /fetch returns i32, not Result<i32, String>.*src\/caller\.rs:L7/.test(b)),
            `expected Rust struct-variant & ? breaks, got: ${JSON.stringify(rustBroken)}`,
        );

        // 2. TS `export { MyIface }` -> `export type { MyIface }` stays silent even when re-exported!
        const tsFiles = {
            "src/inner.ts": "export interface MyIface { id: string; }\n",
            "src/mod.ts": 'import { MyIface } from "./inner";\nexport { MyIface };\n',
            "src/reexp.ts": 'import { MyIface } from "./mod";\nexport { MyIface };\n',
        };
        const tsSafe = await breaksIn(
            tsFiles,
            "src/mod.ts",
            'import { MyIface } from "./inner";\nexport type { MyIface };\n',
        );
        assert.deepEqual(tsSafe, []);

        // 3. Python `@dataclass(init=False)` does not synthesize a constructor
        const pyFiles = {
            "models.py": "from dataclasses import dataclass\n@dataclass(init=False)\nclass Manual:\n    a: int\n",
            "caller.py": "from models import Manual\nm = Manual()\n",
        };
        const pySafe = await breaksIn(
            pyFiles,
            "models.py",
            "from dataclasses import dataclass\n@dataclass(init=False)\nclass Manual:\n    a: int\n    b: str\n",
        );
        assert.deepEqual(pySafe, []);

        // 4. Go untyped integer literal `5` assigned to external defined type `time.Duration` stays silent
        const goFiles = {
            "go.mod": "module example.com/demo\n\ngo 1.22\n",
            "cfg.go": 'package demo\nimport "time"\ntype Opts struct { Timeout int; _ time.Duration }\n',
            "use.go": "package demo\nfunc init() { o := Opts{Timeout: 5}; o.Timeout = 10; _ = o }\n",
        };
        const goSafe = await breaksIn(
            goFiles,
            "cfg.go",
            'package demo\nimport "time"\ntype Opts struct { Timeout time.Duration; _ time.Duration }\n',
        );
        assert.deepEqual(goSafe, []);
    });

    test("same-line wrong-receiver reads/writes do not false-alarm in TS (readonly, narrowed, union tag, null) or Go", async () => {
        // 1. TS readonly, narrowed prop, union tag, and non-null same-line wrong-receiver guards
        const tsFiles = {
            "src/api.ts": [
                "export interface State { count: number; }",
                "export interface Opts { val: string | number; }",
                'export type Event = { kind: "click"; x: number } | { kind: "scroll"; y: number };',
                "export interface RefBox { current: string | null; }",
                "",
            ].join("\n"),
            "src/caller.ts": [
                'import type { State, Opts, Event, RefBox } from "./api";',
                "interface Local { count: number; val: string | number; kind: string; current: string | null; }",
                "export function f1(s: State, local: Local) { local.count = s.count; }",
                "export function f2(o: Opts, local: Local) { local.val = 42; return o.val; }",
                'export function f3(e: Event, other: Local) { if (other.kind === "scroll" && e.kind === "click") return 1; return 0; }',
                "export function f4(r: RefBox, local: Local) { local.current = null; return r.current; }",
                "",
            ].join("\n"),
        };
        const tsSafe = await breaksIn(
            tsFiles,
            "src/api.ts",
            [
                "export interface State { readonly count: number; }",
                "export interface Opts { val: string; }",
                'export type Event = { kind: "click"; x: number };',
                "export interface RefBox { current: string; }",
                "",
            ].join("\n"),
        );
        assert.deepEqual(tsSafe, []);

        // 2. Go same-line multi-assign reading Config.Port into Other.Port
        const goFiles = {
            "go.mod": "module example.com/demo\n\ngo 1.22\n",
            "cfg.go": "package demo\ntype Config struct { Port int }\ntype Other struct { Port int }\n",
            "use.go": ["package demo", "func run(c *Config, o *Other) {", "    o.Port, _ = 80, c.Port", "}", ""].join(
                "\n",
            ),
        };
        const goSafe = await breaksIn(
            goFiles,
            "cfg.go",
            "package demo\ntype Config struct { Port string }\ntype Other struct { Port int }\n",
        );
        assert.deepEqual(goSafe, []);
    });

    test("Rust generic pass-through respects Error/project supertraits & external bounds, and concrete types respect proc-macro attrs", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod api;\npub mod traits;\npub mod caller;\n",
            "src/api.rs": ["pub fn log_it<T>(_x: T) {}", "pub fn process<T>(_x: T) {}", ""].join("\n"),
            "src/traits.rs": ["pub trait MyCloneTrait: Clone {}", "pub trait OnlyDebug: std::fmt::Debug {}", ""].join(
                "\n",
            ),
            "src/caller.rs": [
                "use crate::api::{log_it, process};",
                "use crate::traits::{MyCloneTrait, OnlyDebug};",
                "#[derive_where(Clone)]",
                "pub struct MacroCloned { pub x: i32 }",
                "#[derive(Derivative)]",
                "pub struct CustomDerived { pub x: i32 }",
                '#[cfg_attr(feature = "extra", educe(Clone))]',
                "pub struct CfgMacroCloned { pub x: i32 }",
                "pub fn ok_error<E: std::error::Error>(e: E) { log_it(e); }",
                "pub fn ok_super<U: MyCloneTrait>(x: U) { process(x); }",
                "pub fn ok_ext<U: external_crate::Mystery>(x: U) { process(x); }",
                "pub fn ok_macros(a: MacroCloned, b: CustomDerived, c: CfgMacroCloned) { process(a); process(b); process(c); }",
                "pub fn bad_only_debug<U: OnlyDebug>(x: U) { process(x); }",
                "",
            ].join("\n"),
        };

        const broken = await breaksIn(
            files,
            "src/api.rs",
            ["pub fn log_it<T: std::fmt::Debug>(_x: T) {}", "pub fn process<T: Clone>(_x: T) {}", ""].join("\n"),
        );
        assert.ok(
            broken.some((b) => /process requires `T: Clone`.*src\/caller\.rs:L13/.test(b)),
            `expected OnlyDebug pass-through break on L13, got: ${JSON.stringify(broken)}`,
        );
        assert.ok(
            !broken.some((b) => /L9|L10|L11|L12/.test(b)),
            `Error supertrait, project supertrait, external bound, and proc-macro structs must not false-alarm: ${JSON.stringify(broken)}`,
        );
    });
});
