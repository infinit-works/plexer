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
    const root = mkdtempSync(join(tmpdir(), "plexer-w8-witness-"));
    dirs.push(root);
    for (const [rel, text] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, text);
    }
    await warmGrammars(Object.keys(files).filter((f) => /\.(?:ts|tsx|rs|py|pyi)$/.test(f)));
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

describe("Wave 8C-1: Cross-file non-null -> nullable / wrapper return tightening", () => {
    test("Rust T -> Option<T> and T -> Result<T, E> flags direct deref, destructure, non-null param, and skips safe unwraps", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": ["pub mod api;", "pub mod caller;", ""].join("\n"),
            "src/api.rs": [
                "pub struct User { pub name: String }",
                "impl User { pub fn len(&self) -> usize { self.name.len() } }",
                "pub fn get_user() -> User { User { name: String::new() } }",
                "pub fn get_pair() -> (i32, i32) { (1, 2) }",
                "pub fn find_opt() -> Option<User> { None }",
                "pub fn consume(u: User) -> usize { u.len() }",
                "",
            ].join("\n"),
            "src/caller.rs": [
                "use crate::api::{User, consume, get_pair, get_user};",
                "pub fn bad_deref() -> usize { get_user().len() }",
                "pub fn bad_local() -> usize { let u = get_user(); u.len() }",
                "pub fn bad_destructure() -> i32 { let (a, b) = get_pair(); a + b }",
                "pub fn bad_param() -> usize { consume(get_user()) }",
                "pub fn ok_unwrap() -> usize { get_user().unwrap().len() }",
                "pub fn ok_try() -> Option<usize> { Some(get_user()?.len()) }",
                "pub fn ok_if_let() -> usize { if let Some(u) = get_user() { u.len() } else { 0 } }",
                "pub fn ok_match() -> usize { match get_user() { Some(u) => u.len(), None => 0 } }",
                "pub fn ok_map() -> Option<usize> { get_user().map(|u| u.len()) }",
                'pub fn ok_expect() -> usize { get_user().expect("msg").len() }',
                "pub fn ok_match_res() -> usize { match get_user() { Ok(u) => u.len(), Err(_) => 0 } }",
                "",
            ].join("\n"),
        };

        // T -> Option<T> on get_user and get_pair
        const toOpt = files["src/api.rs"]
            .replace("pub fn get_user() -> User", "pub fn get_user() -> Option<User>")
            .replace("pub fn get_pair() -> (i32, i32)", "pub fn get_pair() -> Option<(i32, i32)>");
        const optBreaks = await breaksIn(files, "src/api.rs", toOpt);
        assert.ok(
            optBreaks.some((b) => /src\/caller\.rs:L2/.test(b)),
            `expected L2 deref break: ${optBreaks}`,
        );
        assert.ok(
            optBreaks.some((b) => /src\/caller\.rs:L3/.test(b)),
            `expected L3 local deref break: ${optBreaks}`,
        );
        assert.ok(
            optBreaks.some((b) => /src\/caller\.rs:L4/.test(b)),
            `expected L4 destructure break: ${optBreaks}`,
        );
        assert.ok(
            optBreaks.some((b) => /src\/caller\.rs:L5/.test(b)),
            `expected L5 non-null param break: ${optBreaks}`,
        );
        assert.ok(
            !optBreaks.some((b) => /src\/caller\.rs:L(?:6|7|8|9|10|11)\b/.test(b)),
            `unexpected FP on safe unwraps: ${optBreaks}`,
        );

        // T -> Result<T, String>
        const toRes = files["src/api.rs"].replace(
            "pub fn get_user() -> User",
            "pub fn get_user() -> Result<User, String>",
        );
        const resBreaks = await breaksIn(files, "src/api.rs", toRes);
        assert.ok(
            resBreaks.some((b) => /src\/caller\.rs:L2/.test(b)),
            `expected L2 Result deref break: ${resBreaks}`,
        );
        assert.ok(
            resBreaks.some((b) => /src\/caller\.rs:L5/.test(b)),
            `expected L5 Result param break: ${resBreaks}`,
        );
        assert.ok(
            !resBreaks.some((b) => /src\/caller\.rs:L(?:6|7|10|11|12)\b/.test(b)),
            `unexpected FP on Result safe unwraps: ${resBreaks}`,
        );

        // Negative: already Option<User> before -> no break
        const alreadyOpt = files["src/api.rs"].replace(
            "pub fn find_opt() -> Option<User> { None }",
            "pub fn find_opt() -> Option<User> { None /* edited */ }",
        );
        const noBreaks = await breaksIn(files, "src/api.rs", alreadyOpt);
        assert.deepEqual(noBreaks, []);
    });

    test("TS T -> T | undefined and T | null flags deref, destructure, non-null param, and skips ?. / guards / ??", async () => {
        const files = {
            "src/api.ts": [
                "export interface User { name: string }",
                "export function getUser(): User { return { name: 'a' }; }",
                "export function maybeUser(): User | undefined { return undefined; }",
                "export function greet(u: User): string { return u.name; }",
                "export function greetOpt(u?: User): string { return u?.name ?? ''; }",
                "",
            ].join("\n"),
            "src/caller.ts": [
                'import { getUser, greet, greetOpt, maybeUser, type User } from "./api";',
                "export function badDeref() { return getUser().name; }",
                "export function badLocal() { const u = getUser(); return u.name; }",
                "export function badDestructure() { const { name } = getUser(); return name; }",
                "export function badParam() { return greet(getUser()); }",
                "export function badTypedVar() { const u: User = getUser(); return u; }",
                "export function okOptChain() { return getUser()?.name; }",
                "export function okGuardedLocal() { const u = getUser(); if (!u) return ''; return u.name; }",
                "export function okNullishDestructure() { const { name } = getUser() ?? { name: '' }; return name; }",
                "export function okOptParam() { return greetOpt(getUser()); }",
                "export function okAlreadyNullable() { return maybeUser()?.name; }",
                "",
            ].join("\n"),
        };

        const toUndef = files["src/api.ts"].replace("getUser(): User", "getUser(): User | undefined");
        const breaks = await breaksIn(files, "src/api.ts", toUndef);
        for (const ln of [2, 3, 4, 5, 6]) {
            assert.ok(
                breaks.some((b) => new RegExp(`src/caller\\.ts:L${ln}\\b`).test(b)),
                `expected TS L${ln} break: ${breaks}`,
            );
        }
        assert.ok(
            !breaks.some((b) => /src\/caller\.ts:L(?:7|8|9|10|11)\b/.test(b)),
            `unexpected TS FP on guarded/optional uses: ${breaks}`,
        );

        // Negative: already nullable before -> adding null when already undefined? Wait: already nullable before is excluded.
        const alreadyNull = files["src/api.ts"].replace(
            "maybeUser(): User | undefined",
            "maybeUser(): User | undefined | null",
        );
        const neg = await breaksIn(files, "src/api.ts", alreadyNull);
        assert.deepEqual(neg, []);
    });

    test("Python T -> Optional[T] and T | None flags deref, unpack, non-null param, and skips is not None / or guards", async () => {
        const files = {
            "pkg/api.py": [
                "from typing import Optional",
                "def get_name() -> str:",
                '    return "alice"',
                "def get_pair() -> tuple[str, str]:",
                '    return ("a", "b")',
                "def consume(name: str) -> int:",
                "    return len(name)",
                "",
            ].join("\n"),
            "pkg/caller.py": [
                "from pkg.api import consume, get_name, get_pair",
                "def bad_deref():",
                "    return get_name().strip()",
                "def bad_local():",
                "    s = get_name()",
                "    return s.upper()",
                "def bad_unpack():",
                "    a, b = get_pair()",
                "    return a",
                "def bad_param():",
                "    return consume(get_name())",
                "def ok_is_not_none():",
                "    s = get_name()",
                "    if s is not None:",
                "        return s.upper()",
                "def ok_or_fallback():",
                '    s = get_name() or ""',
                "    return s.upper()",
                "def ok_early_guard():",
                "    s = get_name()",
                "    if s is None:",
                '        return ""',
                "    return s.upper()",
                "def ok_ternary():",
                "    s = get_name()",
                '    return s.upper() if s is not None else ""',
                "",
            ].join("\n"),
        };

        const toOpt = files["pkg/api.py"]
            .replace("def get_name() -> str:", "def get_name() -> Optional[str]:")
            .replace("def get_pair() -> tuple[str, str]:", "def get_pair() -> tuple[str, str] | None:");
        const breaks = await breaksIn(files, "pkg/api.py", toOpt);
        for (const ln of [3, 5, 8, 11]) {
            assert.ok(
                breaks.some((b) => new RegExp(`pkg/caller\\.py:L${ln}\\b`).test(b)),
                `expected Py L${ln} break: ${breaks}`,
            );
        }
        assert.ok(
            !breaks.some((b) => /pkg\/caller\.py:L(?:13|15|17|18|20|23|25|26)\b/.test(b)),
            `unexpected Python FP on guarded uses: ${breaks}`,
        );
    });
});

describe("Wave 8C-2: Rust & TypeScript exhaustiveness breaks", () => {
    test("Rust pub enum added variant breaks non-wildcard match, skips wildcard/catch-all and #[non_exhaustive], and flags variant removal/shape changes", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod types;\npub mod caller;\n",
            "src/types.rs": [
                "pub enum Mode {",
                "    Fast,",
                "    Safe(u32),",
                "    Custom { level: u8 },",
                "}",
                "#[non_exhaustive]",
                "pub enum OpenKind {",
                "    One,",
                "    Two,",
                "}",
                "",
            ].join("\n"),
            "src/caller.rs": [
                "use crate::types::{Mode, OpenKind};",
                "pub fn bad_match(m: Mode) -> u32 {",
                "    match m {",
                "        Mode::Fast => 0,",
                "        Mode::Safe(n) => n,",
                "        Mode::Custom { level } => level as u32,",
                "    }",
                "}",
                "pub fn ok_wildcard(m: Mode) -> u32 {",
                "    match m {",
                "        Mode::Fast => 0,",
                "        _ => 1,",
                "    }",
                "}",
                "pub fn ok_catchall(m: Mode) -> u32 {",
                "    match m {",
                "        Mode::Fast => 0,",
                "        other => { let _ = other; 2 }",
                "    }",
                "}",
                "pub fn open_match(k: OpenKind) -> u32 {",
                "    match k {",
                "        OpenKind::One => 1,",
                "        OpenKind::Two => 2,",
                "    }",
                "}",
                "pub fn make_fast() -> Mode { Mode::Fast }",
                "",
            ].join("\n"),
            "tests/integ.rs": [
                "use demo::types::OpenKind;",
                "pub fn ext_match(k: OpenKind) -> u32 {",
                "    match k {",
                "        OpenKind::One => 1,",
                "        OpenKind::Two => 2,",
                "    }",
                "}",
                "",
            ].join("\n"),
        };

        // 1. Adding a variant to `Mode` flags `bad_match` (L3), NOT `ok_wildcard` (L10) or `ok_catchall` (L16).
        const addMode = files["src/types.rs"].replace(
            "    Custom { level: u8 },\n",
            "    Custom { level: u8 },\n    Turbo,\n",
        );
        const addBreaks = await breaksIn(files, "src/types.rs", addMode);
        assert.ok(
            addBreaks.some((b) => /src\/caller\.rs:L3\b/.test(b)),
            `expected match break at L3: ${addBreaks}`,
        );
        assert.ok(
            !addBreaks.some((b) => /src\/caller\.rs:L(?:10|16)\b/.test(b)),
            `unexpected FP on wildcard/catch-all: ${addBreaks}`,
        );

        // 2. Adding a variant to `#[non_exhaustive] OpenKind` breaks same-crate match (src/caller.rs)
        //    but stays silent for external-crate callers (tests/integ.rs).
        const addOpen = files["src/types.rs"].replace("    Two,\n", "    Two,\n    Three,\n");
        const openBreaks = await breaksIn(files, "src/types.rs", addOpen);
        assert.ok(
            openBreaks.some((b) => /src\/caller\.rs:L22\b/.test(b)),
            `expected same-crate #[non_exhaustive] break in src/caller.rs: ${openBreaks}`,
        );
        assert.ok(
            !openBreaks.some((b) => /tests\/integ\.rs\b/.test(b)),
            `unexpected cross-crate #[non_exhaustive] break in tests/integ.rs: ${openBreaks}`,
        );

        // 3. Changing `Fast` from unit to tuple `Fast(bool)` breaks `Mode::Fast` in patterns & constructor (L4, L11, L17, L27).
        const shapeMode = files["src/types.rs"].replace("    Fast,", "    Fast(bool),");
        const shapeBreaks = await breaksIn(files, "src/types.rs", shapeMode);
        assert.ok(
            shapeBreaks.some((b) => /src\/caller\.rs:L27\b/.test(b)),
            `expected constructor shape break at L27: ${shapeBreaks}`,
        );
        assert.ok(
            shapeBreaks.some((b) => /src\/caller\.rs:L4\b/.test(b)),
            `expected match pattern shape break at L4: ${shapeBreaks}`,
        );
    });

    test("TS discriminated union added literal breaks switch with never assertion (skips plain default), removed literal breaks case branch", async () => {
        const files = {
            "src/events.ts": [
                'export type Action = { kind: "start"; id: string } | { kind: "stop"; code: number };',
                "",
            ].join("\n"),
            "src/handler.ts": [
                'import type { Action } from "./events";',
                "function assertNever(x: never): never { throw new Error(String(x)); }",
                "export function badNeverVar(a: Action): string {",
                "    switch (a.kind) {",
                '        case "start": return a.id;',
                '        case "stop": return String(a.code);',
                "        default: {",
                "            const _: never = a;",
                "            return _;",
                "        }",
                "    }",
                "}",
                "export function badAssertNever(a: Action): string {",
                "    switch (a.kind) {",
                '        case "start": return a.id;',
                '        case "stop": return String(a.code);',
                "        default: return assertNever(a);",
                "    }",
                "}",
                "export function okPlainDefault(a: Action): string {",
                "    switch (a.kind) {",
                '        case "start": return a.id;',
                '        case "stop": return String(a.code);',
                '        default: return "fallback";',
                "    }",
                "}",
                "",
            ].join("\n"),
        };

        // 1. Adding `{ kind: "pause" }` flags `badNeverVar` (L4) and `badAssertNever` (L14), NOT `okPlainDefault` (L21).
        const addTag =
            'export type Action = { kind: "start"; id: string } | { kind: "stop"; code: number } | { kind: "pause" };\n';
        const addBreaks = await breaksIn(files, "src/events.ts", addTag);
        assert.ok(
            addBreaks.some((b) => /src\/handler\.ts:L4\b/.test(b)),
            `expected L4 never-var switch break: ${addBreaks}`,
        );
        assert.ok(
            addBreaks.some((b) => /src\/handler\.ts:L14\b/.test(b)),
            `expected L14 assertNever switch break: ${addBreaks}`,
        );
        assert.ok(
            !addBreaks.some((b) => /src\/handler\.ts:L21\b/.test(b)),
            `unexpected FP on plain default switch: ${addBreaks}`,
        );

        // 2. Removing `"stop"` breaks `case "stop":` lines (L6, L16, L23).
        const remTag = 'export type Action = { kind: "start"; id: string } | { kind: "reset" };\n';
        const remBreaks = await breaksIn(files, "src/events.ts", remTag);
        assert.ok(
            remBreaks.some((b) => /src\/handler\.ts:L6\b/.test(b)),
            `expected L6 removed case break: ${remBreaks}`,
        );
        assert.ok(
            remBreaks.some((b) => /src\/handler\.ts:L16\b/.test(b)),
            `expected L16 removed case break: ${remBreaks}`,
        );
    });
});

describe("Wave 8C-3: Rust mutability & visibility tightening", () => {
    test("Rust &T -> &mut T and &self -> &mut self flags immutable callers and skips &mut / mut bindings", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod api;\npub mod caller;\n",
            "src/api.rs": [
                "pub struct Buf { pub n: usize }",
                "impl Buf {",
                "    pub fn new() -> Self { Self { n: 0 } }",
                "    pub fn peek(&self) -> usize { self.n }",
                "}",
                "pub fn inspect(b: &Buf) -> usize { b.n }",
                "",
            ].join("\n"),
            "src/caller.rs": [
                "use crate::api::{Buf, inspect};",
                "pub fn bad_ref_arg(b: Buf) -> usize { inspect(&b) }",
                "pub fn bad_imm_param(b: &Buf) -> usize { inspect(b) }",
                "pub fn ok_mut_arg(mut b: Buf) -> usize { inspect(&mut b) }",
                "pub fn bad_local_recv() -> usize { let b = Buf::new(); b.peek() }",
                "pub fn bad_param_recv(b: &Buf) -> usize { b.peek() }",
                "pub fn ok_mut_local_recv() -> usize { let mut b = Buf::new(); b.peek() }",
                "pub fn ok_mut_ref_recv(b: &mut Buf) -> usize { b.peek() }",
                "pub fn ok_temp_recv() -> usize { Buf::new().peek() }",
                "",
            ].join("\n"),
        };

        const mutated = files["src/api.rs"]
            .replace("pub fn peek(&self)", "pub fn peek(&mut self)")
            .replace("pub fn inspect(b: &Buf)", "pub fn inspect(b: &mut Buf)");
        const breaks = await breaksIn(files, "src/api.rs", mutated);
        for (const ln of [2, 3, 5, 6]) {
            assert.ok(
                breaks.some((b) => new RegExp(`src/caller\\.rs:L${ln}\\b`).test(b)),
                `expected Rust mut break L${ln}: ${breaks}`,
            );
        }
        assert.ok(
            !breaks.some((b) => /src\/caller\.rs:L(?:4|7|8|9)\b/.test(b)),
            `unexpected FP on mut/&mut/temp callers: ${breaks}`,
        );
    });

    test("Rust visibility narrowing respects Cargo.toml package roots and module tree paths", async () => {
        const files = {
            "Cargo.toml": '[workspace]\nmembers = ["crates/core", "crates/app"]\n',
            "crates/core/Cargo.toml": '[package]\nname = "core_lib"\nversion = "0.1.0"\nedition = "2021"\n',
            "crates/core/src/lib.rs": ["pub mod sub;", "pub mod sibling;", "pub fn core_api() -> i32 { 1 }", ""].join(
                "\n",
            ),
            "crates/core/src/sub.rs": [
                "pub mod child;",
                "pub fn helper() -> i32 { 2 }",
                "pub struct Engine;",
                "impl Engine { pub fn tick(&self) -> i32 { 3 } }",
                "",
            ].join("\n"),
            "crates/core/src/sub/child.rs": ["use super::helper;", "pub fn from_child() -> i32 { helper() }", ""].join(
                "\n",
            ),
            "crates/core/src/sibling.rs": [
                "use crate::sub::{Engine, helper};",
                "pub fn from_sibling() -> i32 { let e = Engine; helper() + e.tick() }",
                "",
            ].join("\n"),
            "crates/core/tests/integration.rs": [
                "use core_lib::core_api;",
                "fn test_it() { let _ = core_api(); }",
                "",
            ].join("\n"),
            "crates/app/Cargo.toml":
                '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\ncore_lib = { path = "../core" }\n',
            "crates/app/src/main.rs": ["use core_lib::core_api;", "fn main() { let _ = core_api(); }", ""].join("\n"),
        };

        // 1. Narrowing `core_api` from `pub` -> `pub(crate)` breaks integration test & external crate `crates/app`, NOT same-crate users.
        const toPubCrate = files["crates/core/src/lib.rs"].replace("pub fn core_api()", "pub(crate) fn core_api()");
        const crateBreaks = await breaksIn(files, "crates/core/src/lib.rs", toPubCrate);
        assert.ok(
            crateBreaks.some((b) => /crates\/core\/tests\/integration\.rs/.test(b)),
            `expected integration test break for pub(crate): ${crateBreaks}`,
        );
        assert.ok(
            crateBreaks.some((b) => /crates\/app\/src\/main\.rs/.test(b)),
            `expected cross-crate app break for pub(crate): ${crateBreaks}`,
        );

        // 2. Narrowing `helper` and `Engine::tick` from `pub` -> private breaks `sibling.rs` while NOT flagging `sub/child.rs`!
        const toPrivate = files["crates/core/src/sub.rs"]
            .replace("pub fn helper()", "fn helper()")
            .replace("pub fn tick(&self)", "fn tick(&self)");
        const privBreaks = await breaksIn(files, "crates/core/src/sub.rs", toPrivate);
        assert.ok(
            privBreaks.some((b) => /crates\/core\/src\/sibling\.rs/.test(b)),
            `expected sibling break: ${privBreaks}`,
        );
        assert.ok(
            !privBreaks.some((b) => /crates\/core\/src\/sub\/child\.rs/.test(b)),
            `unexpected FP on child module: ${privBreaks}`,
        );
    });
});

describe("Wave 8C-4: TS optional->required property & TS/Python multi-overload removal", () => {
    test("TS optional -> required property flags var decl, return, arrow, and call arg, skipping ...spread and T | undefined", async () => {
        const files = {
            "src/config.ts": [
                "export interface Config {",
                "    host: string;",
                "    port?: number;",
                "    tag?: string | undefined;",
                "}",
                "export function boot(c: Config): void {}",
                "",
            ].join("\n"),
            "src/caller.ts": [
                'import { boot, type Config } from "./config";',
                'const badVar: Config = { host: "localhost" };',
                'function badRet(): Config { return { host: "localhost" }; }',
                'const badArrow = (): Config => ({ host: "localhost" });',
                'boot({ host: "localhost" });',
                'function okSpread(base: Config): Config { return { ...base, host: "x" }; }',
                'const okPartial: Partial<Config> = { host: "localhost" };',
                'const okFull: Config = { host: "localhost", port: 8080 };',
                "",
            ].join("\n"),
        };

        // 1. `port?: number` -> `port: number` flags L2, L3, L4, L5, NOT L6 (spread), L7 (Partial), L8 (has port).
        const reqPort = files["src/config.ts"].replace("port?: number;", "port: number;");
        const breaks = await breaksIn(files, "src/config.ts", reqPort);
        for (const ln of [2, 3, 4, 5]) {
            assert.ok(
                breaks.some((b) => new RegExp(`src/caller\\.ts:L${ln}\\b`).test(b)),
                `expected TS opt->req break L${ln}: ${breaks}`,
            );
        }
        assert.ok(
            !breaks.some((b) => /src\/caller\.ts:L(?:6|7|8)\b/.test(b)),
            `unexpected FP on spread/Partial/full literal: ${breaks}`,
        );
    });

    test("TS & Python multi-overload removal flags callers matching only the removed overload and skips surviving overloads", async () => {
        const tsFiles = {
            "src/parse.ts": [
                'export function parse(mode: "json", raw: string): object;',
                'export function parse(mode: "text", raw: string): string;',
                "export function parse(mode: string, raw: string): unknown { return raw; }",
                "",
            ].join("\n"),
            "src/caller.ts": [
                'import { parse } from "./parse";',
                'export const a = parse("json", "{}");',
                'export const b = parse("text", "hi");',
                'export function c(args: [string, string]) { return parse(...(args as ["text", string])); }',
                "",
            ].join("\n"),
        };

        const tsAfter = tsFiles["src/parse.ts"].replace(
            'export function parse(mode: "json", raw: string): object;\n',
            "",
        );
        const tsBreaks = await breaksIn(tsFiles, "src/parse.ts", tsAfter);
        assert.ok(
            tsBreaks.some((b) => /src\/caller\.ts:L2\b/.test(b)),
            `expected TS overload break L2: ${tsBreaks}`,
        );
        assert.ok(
            !tsBreaks.some((b) => /src\/caller\.ts:L(?:3|4)\b/.test(b)),
            `unexpected TS overload FP: ${tsBreaks}`,
        );

        const pyFiles = {
            "pkg/parse.py": [
                "from typing import Literal, overload",
                "@overload",
                'def decode(fmt: Literal["json"], raw: str) -> dict: ...',
                "@overload",
                'def decode(fmt: Literal["text"], raw: str) -> str: ...',
                "def decode(fmt: str, raw: str) -> object:",
                "    return raw",
                "",
            ].join("\n"),
            "pkg/caller.py": [
                "from pkg.parse import decode",
                'a = decode("json", "{}")',
                'b = decode("text", "hi")',
                "",
            ].join("\n"),
        };

        const pyAfter = pyFiles["pkg/parse.py"].replace(
            '@overload\ndef decode(fmt: Literal["json"], raw: str) -> dict: ...\n',
            "",
        );
        const pyBreaks = await breaksIn(pyFiles, "pkg/parse.py", pyAfter);
        assert.ok(
            pyBreaks.some((b) => /pkg\/caller\.py:L2\b/.test(b)),
            `expected Py overload break L2: ${pyBreaks}`,
        );
        assert.ok(!pyBreaks.some((b) => /pkg\/caller\.py:L3\b/.test(b)), `unexpected Py overload FP: ${pyBreaks}`);
    });
});

describe("Wave 8 adversarial review regressions", () => {
    test("Rust nullable return shadowing via let, if-let, match, and let-else produces zero FPs", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod api;\npub mod caller;\n",
            "src/api.rs": [
                "pub struct User { pub name: String }",
                "impl User { pub fn len(&self) -> usize { self.name.len() } }",
                "pub fn get_user() -> User { User { name: String::new() } }",
                "",
            ].join("\n"),
            "src/caller.rs": [
                "use crate::api::get_user;",
                "pub fn ok_rebind_unwrap() -> usize { let u = get_user(); let u = u.unwrap(); u.len() }",
                "pub fn ok_if_let_shadow() -> usize { let u = get_user(); if let Some(u) = u { u.len() } else { 0 } }",
                "pub fn ok_match_shadow() -> usize { let u = get_user(); match u { Some(u) => u.len(), None => 0 } }",
                "pub fn ok_let_else_shadow() -> usize { let u = get_user(); let Some(u) = u else { return 0; }; u.len() }",
                "",
            ].join("\n"),
        };
        const toOpt = files["src/api.rs"].replace("pub fn get_user() -> User", "pub fn get_user() -> Option<User>");
        const breaks = await breaksIn(files, "src/api.rs", toOpt);
        assert.deepEqual(breaks, []);
    });

    test("TS outer-call parameter matching skips inner callee param type on same line", async () => {
        const files = {
            "src/api.ts": [
                "export interface User { name: string }",
                "export function getUser(id: string): User { return { name: id }; }",
                "export function maybeConsume(u: User | undefined): string { return u?.name ?? ''; }",
                "",
            ].join("\n"),
            "src/caller.ts": [
                'import { getUser, maybeConsume } from "./api";',
                'export function okNested() { return maybeConsume(getUser("abc")); }',
                "",
            ].join("\n"),
        };
        const toUndef = files["src/api.ts"].replace(
            "getUser(id: string): User",
            "getUser(id: string): User | undefined",
        );
        const breaks = await breaksIn(files, "src/api.ts", toUndef);
        assert.deepEqual(breaks, []);
    });

    test("Rust mut self caller and let mut shadowing produce zero mutability FPs", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod api;\npub mod caller;\n",
            "src/api.rs": [
                "pub struct Buf { pub n: usize }",
                "impl Buf {",
                "    pub fn new() -> Self { Self { n: 0 } }",
                "    pub fn peek(&self) -> usize { self.n }",
                "}",
                "",
            ].join("\n"),
            "src/caller.rs": [
                "use crate::api::Buf;",
                "pub fn ok_mut_shadow() -> usize { let b = Buf::new(); let mut b = b; b.peek() }",
                "pub struct Wrap { pub inner: Buf }",
                "impl Wrap { pub fn run(mut self) -> usize { self.inner.peek() } }",
                "",
            ].join("\n"),
        };
        const mutated = files["src/api.rs"].replace("pub fn peek(&self)", "pub fn peek(&mut self)");
        const breaks = await breaksIn(files, "src/api.rs", mutated);
        assert.deepEqual(breaks, []);
    });

    test("Local Rust enum Mode and TS interface Config do not collide with edited files", async () => {
        const rustFiles = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod api;\npub mod caller;\n",
            "src/api.rs": ["pub fn ping() -> i32 { 1 }", "pub enum Mode { Fast, Safe }", ""].join("\n"),
            "src/caller.rs": [
                "use crate::api::ping;",
                "pub enum Mode { Fast, Safe }",
                "pub fn local_match(m: Mode) -> i32 {",
                "    let _ = ping();",
                "    match m { Mode::Fast => 1, Mode::Safe => 2 }",
                "}",
                "",
            ].join("\n"),
        };
        const rustAfter = rustFiles["src/api.rs"].replace(
            "pub enum Mode { Fast, Safe }",
            "pub enum Mode { Fast, Safe, Turbo }",
        );
        assert.deepEqual(await breaksIn(rustFiles, "src/api.rs", rustAfter), []);

        const tsFiles = {
            "src/config.ts": [
                "export function ping(): number { return 1; }",
                "export interface Config { host: string; port?: number; }",
                "",
            ].join("\n"),
            "src/caller.ts": [
                'import { ping } from "./config";',
                "interface Config { host: string; port?: number; }",
                'export const localCfg: Config = { host: "localhost" };',
                "export const n = ping();",
                "",
            ].join("\n"),
        };
        const tsAfter = tsFiles["src/config.ts"].replace("port?: number;", "port: number;");
        assert.deepEqual(await breaksIn(tsFiles, "src/config.ts", tsAfter), []);
    });
});
