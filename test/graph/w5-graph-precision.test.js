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
    const root = mkdtempSync(join(tmpdir(), `plexer-w5-${prefix}-`));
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

function hasAnyEdgeFromPath(graph, sourcePath, target, relation = null) {
    return graph.edges.some(
        (e) =>
            (e.source === sourcePath || e.source.startsWith(`${sourcePath}#`)) &&
            e.target === target &&
            (relation === null || e.relation === relation),
    );
}

afterEach(() => {
    closeSqliteStores();
    while (tempDirs.length) {
        const dir = tempDirs.pop();
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("Wave 5 Pillar 1 — TypeScript merged-declaration type+value parity (TS-1..TS-7)", () => {
    test("TS-1: 3+ segment as/satisfies member expressions, generics, unions, chains, and instance property access", async () => {
        const graph = await buildAndLoad("ts-1-as-satisfies", {
            "src/core.ts": [
                "export namespace Ns {",
                "    export interface Helper<T = unknown> {",
                "        prop: T;",
                "        format(): string;",
                "    }",
                "    export const Helper = {",
                "        make<T>(v: T): Helper<T> { return { prop: v, format() { return String(v); } }; },",
                "    };",
                "}",
                "export const Ns = { version: 1 };",
                "",
            ].join("\n"),
            "src/consumer.ts": [
                'import * as core from "./core";',
                "",
                "export function useAsBasic(x: unknown) {",
                "    const a = x as core.Ns.Helper;",
                "    return a.format();",
                "}",
                "",
                "export function useAsGeneric(x: unknown) {",
                "    const b = x as core.Ns.Helper<string>;",
                "    return b.format();",
                "}",
                "",
                "export function useAsUnion(x: unknown) {",
                "    const c = x as core.Ns.Helper | null;",
                "    return c;",
                "}",
                "",
                "export function useAsDouble(x: unknown) {",
                "    const d = x as unknown as core.Ns.Helper;",
                "    return d.format();",
                "}",
                "",
                "export function useAsParenProp(x: unknown) {",
                "    const p1 = (x as core.Ns.Helper).format();",
                "    const p2 = (x as core.Ns.Helper<string>).format();",
                "    return [p1, p2];",
                "}",
                "",
                "export function useSatisfies(x: any) {",
                "    const s = x satisfies core.Ns.Helper;",
                "    return s.format();",
                "}",
                "",
                "export function useRuntimeValue() {",
                "    return core.Ns.Helper.make('ok');",
                "}",
                "",
            ].join("\n"),
        });

        for (const fn of [
            "src/consumer.ts#useAsBasic",
            "src/consumer.ts#useAsGeneric",
            "src/consumer.ts#useAsUnion",
            "src/consumer.ts#useAsDouble",
            "src/consumer.ts#useAsParenProp",
            "src/consumer.ts#useSatisfies",
        ]) {
            assert.ok(hasEdge(graph, fn, "src/core.ts#Ns.Helper", "references"), `${fn} must reference Ns.Helper type`);
            assert.ok(!hasEdge(graph, fn, "src/core.ts#Ns.Helper~2"), `${fn} must NOT reference Ns.Helper~2 value`);
            assert.ok(!hasEdge(graph, fn, "src/core.ts#Ns~2"), `${fn} must NOT reference Ns~2 value`);
        }

        for (const fn of [
            "src/consumer.ts#useAsBasic",
            "src/consumer.ts#useAsGeneric",
            "src/consumer.ts#useAsDouble",
            "src/consumer.ts#useAsParenProp",
            "src/consumer.ts#useSatisfies",
        ]) {
            assert.ok(
                hasEdge(graph, fn, "src/core.ts#Ns.Helper.format", "calls"),
                `${fn} must preserve instance type flow to Ns.Helper.format`,
            );
        }

        // Control: runtime value call still hits Helper~2 and Helper.make.
        assert.ok(hasEdge(graph, "src/consumer.ts#useRuntimeValue", "src/core.ts#Ns.Helper~2", "references"));
        assert.ok(hasEdge(graph, "src/consumer.ts#useRuntimeValue", "src/core.ts#Ns.Helper.make", "calls"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#useRuntimeValue", "src/core.ts#Ns.Helper"));
    });

    test("TS-2, TS-3, TS-4: extends_clause bare & chained, nested_identifier root, and 3+ segment import_alias", async () => {
        const graph = await buildAndLoad("ts-2-3-4-heritage-alias", {
            "src/core.ts": [
                "export interface DirectSchema { parse(v: unknown): string; }",
                "export const DirectSchema = { parse(v: unknown) { return String(v); } };",
                "export namespace Ns {",
                "    export interface Helper { run(): void; }",
                "    export const Helper = { run() {} };",
                "}",
                "export const Ns = { id: 1 };",
                "export namespace Deep {",
                "    export namespace Sub {",
                "        export interface Foo { value: number; }",
                "        export const Foo = { value: 42 };",
                "    }",
                "}",
                "export const Deep = { tag: 'deep' };",
                "export function mixin(base: unknown): any { return class {}; }",
                "",
            ].join("\n"),
            "src/consumer.ts": [
                'import * as core from "./core";',
                'import { DirectSchema, Deep, mixin } from "./core";',
                "import A = core.Ns.Helper;",
                "",
                "export class C1 extends DirectSchema { parse(v: unknown) { return String(v); } }",
                "export class C2 extends core.Ns.Helper { run() {} }",
                "export class C3 extends mixin(core.DirectSchema) {}",
                "export type AliasUse = A;",
                "export type NestedRoot = Deep.Sub.Foo;",
                "export interface ExtendsNested extends Deep.Sub.Foo {}",
                "",
            ].join("\n"),
        });

        // TS-2 bare extends_clause
        assert.ok(hasEdge(graph, "src/consumer.ts#C1", "src/core.ts#DirectSchema", "extends"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#C1", "src/core.ts#DirectSchema~2"));

        // TS-2 3-segment extends_clause
        assert.ok(hasEdge(graph, "src/consumer.ts#C2", "src/core.ts#Ns.Helper", "extends"));
        assert.ok(hasEdge(graph, "src/consumer.ts#C2", "src/core.ts#Ns", "references"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#C2", "src/core.ts#Ns.Helper~2"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#C2", "src/core.ts#Ns~2"));

        // Negative guard: call expression inside extends_clause keeps value semantics for its argument
        assert.ok(hasEdge(graph, "src/consumer.ts#C3", "src/core.ts#mixin", "calls"));
        assert.ok(hasEdge(graph, "src/consumer.ts#C3", "src/core.ts#DirectSchema~2", "references"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#C3", "src/core.ts#DirectSchema"));

        // TS-4 3+ segment import_alias
        assert.ok(hasEdge(graph, "src/consumer.ts#AliasUse", "src/core.ts#Ns.Helper", "references"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#AliasUse", "src/core.ts#Ns.Helper~2"));
        assert.ok(!hasAnyEdgeFromPath(graph, "src/consumer.ts", "src/core.ts#Ns~2"));

        // TS-3 root identifier of nested_identifier in type position
        assert.ok(hasEdge(graph, "src/consumer.ts#NestedRoot", "src/core.ts#Deep", "references"));
        assert.ok(hasEdge(graph, "src/consumer.ts#NestedRoot", "src/core.ts#Deep.Sub.Foo", "references"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#NestedRoot", "src/core.ts#Deep~2"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#NestedRoot", "src/core.ts#Deep.Sub.Foo~2"));
        assert.ok(hasEdge(graph, "src/consumer.ts#ExtendsNested", "src/core.ts#Deep", "references"));
        assert.ok(hasEdge(graph, "src/consumer.ts#ExtendsNested", "src/core.ts#Deep.Sub.Foo", "extends"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#ExtendsNested", "src/core.ts#Deep~2"));
    });

    test("TS-5: export type / export { type Foo } and split-file barrel re-exports in either order", async () => {
        const graph = await buildAndLoad("ts-5-exports-split-barrel", {
            "src/merged.ts": [
                "export interface Schema { id: string; }",
                "export const Schema = { make(): Schema { return { id: '1' }; } };",
                "",
            ].join("\n"),
            "src/reexport-type-only.ts": ['import { Schema } from "./merged";', "export type { Schema };", ""].join(
                "\n",
            ),
            "src/reexport-inline-type.ts": ['import { Schema } from "./merged";', "export { type Schema };", ""].join(
                "\n",
            ),
            "src/types_only.ts": ["export interface Split { label: string; }", ""].join("\n"),
            "src/vals_only.ts": ["export const Split = { create() { return { label: 'x' }; } };", ""].join("\n"),
            "src/barrel-tv.ts": ['export * from "./types_only";', 'export * from "./vals_only";', ""].join("\n"),
            "src/barrel-vt.ts": ['export * from "./vals_only";', 'export * from "./types_only";', ""].join("\n"),
            "src/barrel-explicit.ts": [
                'export type { Split } from "./types_only";',
                'export { Split } from "./vals_only";',
                "",
            ].join("\n"),
            "src/consumer.ts": [
                'import type { Schema as S1 } from "./reexport-type-only";',
                'import type { Schema as S2 } from "./reexport-inline-type";',
                'import * as bTV from "./barrel-tv";',
                'import * as bVT from "./barrel-vt";',
                'import * as bExp from "./barrel-explicit";',
                'import { Split as DirectTV } from "./barrel-tv";',
                'import { Split as DirectVT } from "./barrel-vt";',
                'import { Split as DirectExp } from "./barrel-explicit";',
                "",
                "export type U1 = S1;",
                "export type U2 = S2;",
                "export type T_TV = bTV.Split;",
                "export type T_VT = bVT.Split;",
                "export type T_Exp = bExp.Split;",
                "export type T_DTV = DirectTV;",
                "export type T_DVT = DirectVT;",
                "export type T_DExp = DirectExp;",
                "export function useValues() {",
                "    return [bTV.Split.create(), bVT.Split.create(), bExp.Split.create(), DirectTV, DirectVT, DirectExp];",
                "}",
                "",
            ].join("\n"),
        });

        // export type { Schema } & export { type Schema } resolve to interface, not Schema~2
        assert.ok(hasEdge(graph, "src/consumer.ts#U1", "src/merged.ts#Schema", "references"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#U1", "src/merged.ts#Schema~2"));
        assert.ok(hasEdge(graph, "src/consumer.ts#U2", "src/merged.ts#Schema", "references"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#U2", "src/merged.ts#Schema~2"));
        assert.ok(!hasAnyEdgeFromPath(graph, "src/reexport-type-only.ts", "src/merged.ts#Schema~2"));
        assert.ok(!hasAnyEdgeFromPath(graph, "src/reexport-inline-type.ts", "src/merged.ts#Schema~2"));

        // Split-file barrels: type positions hit types_only.ts#Split regardless of star/explicit order
        for (const t of [
            "src/consumer.ts#T_TV",
            "src/consumer.ts#T_VT",
            "src/consumer.ts#T_Exp",
            "src/consumer.ts#T_DTV",
            "src/consumer.ts#T_DVT",
            "src/consumer.ts#T_DExp",
        ]) {
            assert.ok(hasEdge(graph, t, "src/types_only.ts#Split", "references"), `${t} must hit types_only.ts#Split`);
            assert.ok(!hasEdge(graph, t, "src/vals_only.ts#Split"), `${t} must NOT hit vals_only.ts#Split`);
        }

        // Value positions hit vals_only.ts#Split and vals_only.ts#Split.create, NOT types_only.ts#Split
        assert.ok(hasEdge(graph, "src/consumer.ts#useValues", "src/vals_only.ts#Split", "references"));
        assert.ok(hasEdge(graph, "src/consumer.ts#useValues", "src/vals_only.ts#Split.create", "calls"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#useValues", "src/types_only.ts#Split"));
    });

    test("TS-6 & TS-7: lookup_type, asserts/type_predicate param guard, type_assertion, and triple-merge interface fallback", async () => {
        const graph = await buildAndLoad("ts-6-7-lookup-triple-merge", {
            "src/core.ts": [
                "export interface Schema { parse(v: unknown): string; }",
                "export const Schema = { parse(v: unknown) { return String(v); } };",
                "export interface Dual { kind: string; }",
                "export namespace Dual {",
                "    export interface Sub { k: number; }",
                "    export const Sub = { k: 1 };",
                "}",
                "export const Dual = { d: 1 };",
                "export namespace $Ns {",
                "    export interface Inner { inst(): void; }",
                "    export const Inner = { create() { return 1; } };",
                "}",
                "export const Val = { ok: true };",
                "",
            ].join("\n"),
            "src/consumer.ts": [
                'import * as core from "./core";',
                "",
                'export type Lookup = core.Schema["parse"];',
                "export function checkAssert(x: unknown): asserts x is core.Dual.Sub {",
                "    if (!x) throw new Error('bad');",
                "}",
                "export function checkPred(x: unknown): x is core.Dual.Sub {",
                "    return Boolean(x);",
                "}",
                "export function checkAngleCast() {",
                "    return <core.Dual.Sub>core.Val;",
                "}",
                "export type TripleType = core.Dual.Sub;",
                "export function useTripleValue() {",
                "    return [core.Dual.Sub.k, core.$Ns.Inner.create()];",
                "}",
                "export function checkNoInstLeak() {",
                "    const obj: any = core.$Ns.Inner;",
                "    return obj;",
                "}",
                "",
            ].join("\n"),
        });

        // TS-6: lookup_type hits Schema interface, not Schema~2
        assert.ok(hasEdge(graph, "src/consumer.ts#Lookup", "src/core.ts#Schema", "references"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#Lookup", "src/core.ts#Schema~2"));

        // TS-6: asserts & type_predicate hit Dual.Sub interface, not Dual.Sub~2
        for (const fn of ["src/consumer.ts#checkAssert", "src/consumer.ts#checkPred"]) {
            assert.ok(hasEdge(graph, fn, "src/core.ts#Dual.Sub", "references"), `${fn} must reference Dual.Sub type`);
            assert.ok(!hasEdge(graph, fn, "src/core.ts#Dual.Sub~2"), `${fn} must NOT reference Dual.Sub~2 value`);
        }

        // TS-6: angle-bracket type_assertion keeps type arg in type space and RHS in value space
        assert.ok(hasEdge(graph, "src/consumer.ts#checkAngleCast", "src/core.ts#Dual.Sub", "references"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#checkAngleCast", "src/core.ts#Dual.Sub~2"));
        assert.ok(hasEdge(graph, "src/consumer.ts#checkAngleCast", "src/core.ts#Val", "references"));

        // TS-7: triple merge type & value + merged namespace member static call
        assert.ok(hasEdge(graph, "src/consumer.ts#TripleType", "src/core.ts#Dual.Sub", "references"));
        assert.ok(!hasEdge(graph, "src/consumer.ts#TripleType", "src/core.ts#Dual.Sub~2"));
        assert.ok(hasEdge(graph, "src/consumer.ts#useTripleValue", "src/core.ts#Dual.Sub~2", "references"));
        assert.ok(hasEdge(graph, "src/consumer.ts#useTripleValue", "src/core.ts#$Ns.Inner.create", "calls"));
        assert.ok(
            !hasEdge(graph, "src/consumer.ts#useTripleValue", "src/core.ts#$Ns.Inner.inst"),
            "interface instance method must not leak onto value access",
        );
    });
});

describe("Wave 5 Pillar 2 — Rust graph recall at ~100% precision (RS-1..RS-8)", () => {
    test("RS-1: UFCS <Type as Trait>::method, assoc const, assoc type, and <Self as Trait>::method", async () => {
        const graph = await buildAndLoad("rs-1-ufcs", {
            "Cargo.toml": '[package]\nname = "ufcs_demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/traits.rs": [
                "pub trait Runnable {",
                "    type Output;",
                "    const VERSION: u32 = 1;",
                "    fn run(&self) -> Self::Output;",
                "}",
                "",
            ].join("\n"),
            "src/widget.rs": [
                "use crate::traits::Runnable;",
                "",
                "pub struct Report { pub code: u32 }",
                "pub struct Widget;",
                "",
                "impl Runnable for Widget {",
                "    type Output = Report;",
                "    fn run(&self) -> Report { Report { code: 0 } }",
                "}",
                "",
                "impl Widget {",
                "    pub fn run_self(&self) -> Report {",
                "        <Self as crate::traits::Runnable>::run(self)",
                "    }",
                "}",
                "",
            ].join("\n"),
            "src/lib.rs": [
                "pub mod traits;",
                "pub mod widget;",
                "use crate::traits::Runnable;",
                "use crate::widget::Widget;",
                "",
                "pub type WidgetOut = <Widget as Runnable>::Output;",
                "",
                "pub fn invoke(w: &Widget) -> u32 {",
                "    let _r = <Widget as Runnable>::run(w);",
                "    <Widget as Runnable>::VERSION",
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(
            hasEdge(graph, "src/lib.rs#invoke", "src/widget.rs#Widget.run", "calls") ||
                hasEdge(graph, "src/lib.rs#invoke", "src/traits.rs#Runnable.run", "calls"),
            "UFCS <Widget as Runnable>::run must resolve to run",
        );
        assert.ok(
            hasEdge(graph, "src/lib.rs#invoke", "src/traits.rs#Runnable.VERSION", "references"),
            "UFCS <Widget as Runnable>::VERSION must resolve to associated const",
        );
        assert.ok(
            hasEdge(graph, "src/widget.rs#Widget.run_self", "src/widget.rs#Widget.run", "calls") ||
                hasEdge(graph, "src/widget.rs#Widget.run_self", "src/traits.rs#Runnable.run", "calls"),
            "UFCS <Self as crate::traits::Runnable>::run must resolve",
        );
        assert.ok(
            hasEdge(graph, "src/lib.rs#WidgetOut", "src/widget.rs#Report", "references") ||
                hasEdge(graph, "src/lib.rs#WidgetOut", "src/traits.rs#Runnable.Output", "references") ||
                hasEdge(graph, "src/lib.rs#WidgetOut", "src/widget.rs#Widget", "references"),
            "UFCS <Widget as Runnable>::Output must resolve associated type",
        );
    });

    test('RS-2: include!("...") star-imports const, static, fn, and struct across modules and crates', async () => {
        const graph = await buildAndLoad("rs-2-include", {
            "Cargo.toml": '[workspace]\nmembers = ["core_inc", "app_inc"]\n',
            "core_inc/Cargo.toml": '[package]\nname = "core_inc"\nversion = "0.1.0"\nedition = "2021"\n',
            "core_inc/src/inc_part.rs": [
                "pub const INC_MAGIC: u32 = 7;",
                'pub static INC_TAG: &str = "inc";',
                "pub struct IncToken;",
                "pub fn inc_helper() -> u32 { INC_MAGIC }",
                "",
            ].join("\n"),
            "core_inc/src/lib.rs": [
                'include!("inc_part.rs");',
                "pub fn local_use() -> u32 { inc_helper() + INC_MAGIC }",
                "",
            ].join("\n"),
            "app_inc/Cargo.toml": [
                "[package]",
                'name = "app_inc"',
                'version = "0.1.0"',
                'edition = "2021"',
                "[dependencies]",
                'core_inc = { path = "../core_inc" }',
                "",
            ].join("\n"),
            "app_inc/src/lib.rs": [
                "use core_inc::{INC_MAGIC, INC_TAG, IncToken, inc_helper};",
                "pub fn consume() -> (u32, &'static str, IncToken) {",
                "    (inc_helper() + INC_MAGIC, INC_TAG, IncToken)",
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "core_inc/src/lib.rs#local_use", "core_inc/src/inc_part.rs#inc_helper", "calls"));
        assert.ok(hasEdge(graph, "core_inc/src/lib.rs#local_use", "core_inc/src/inc_part.rs#INC_MAGIC", "references"));
        assert.ok(hasEdge(graph, "app_inc/src/lib.rs#consume", "core_inc/src/inc_part.rs#inc_helper", "calls"));
        assert.ok(hasEdge(graph, "app_inc/src/lib.rs#consume", "core_inc/src/inc_part.rs#INC_MAGIC", "references"));
        assert.ok(hasEdge(graph, "app_inc/src/lib.rs#consume", "core_inc/src/inc_part.rs#INC_TAG", "references"));
        assert.ok(hasEdge(graph, "app_inc/src/lib.rs#consume", "core_inc/src/inc_part.rs#IncToken", "references"));
    });

    test("RS-3: Rust 2021 format-string captures strictly lexical (skips escaped braces, locals, and explicit named args)", async () => {
        const graph = await buildAndLoad("rs-3-format-captures", {
            "Cargo.toml": '[package]\nname = "fmt_demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/consts.rs": [
                'pub const ERR_PREFIX: &str = "ERR";',
                "pub const MAX_ARGS: usize = 16;",
                "pub const CONST_A: u32 = 42;",
                "pub const ESCAPED: u32 = 99;",
                "pub static shadowed_val: u32 = 5;",
                "pub const NAMED_ARG: u32 = 6;",
                "",
            ].join("\n"),
            "src/lib.rs": [
                "pub mod consts;",
                "use std::fmt::Write;",
                "use crate::consts::{CONST_A, ERR_PREFIX, ESCAPED, MAX_ARGS, NAMED_ARG, shadowed_val};",
                "",
                "pub fn format_msg() -> String {",
                '    format!("{ERR_PREFIX}: {MAX_ARGS:#x}")',
                "}",
                "",
                "pub fn write_msg(out: &mut String) {",
                '    let _ = write!(out, "val={CONST_A}");',
                "}",
                "",
                "pub fn negative_controls(param_shadow: u32) -> String {",
                "    let shadowed_val = 1;",
                '    format!("{{ESCAPED}} {shadowed_val} {param_shadow} {NAMED_ARG}", NAMED_ARG = 123)',
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "src/lib.rs#format_msg", "src/consts.rs#ERR_PREFIX", "references"));
        assert.ok(hasEdge(graph, "src/lib.rs#format_msg", "src/consts.rs#MAX_ARGS", "references"));
        assert.ok(hasEdge(graph, "src/lib.rs#write_msg", "src/consts.rs#CONST_A", "references"));

        // Strictly lexical negative controls: ZERO false edges!
        assert.ok(
            !hasEdge(graph, "src/lib.rs#negative_controls", "src/consts.rs#ESCAPED"),
            "escaped {{ESCAPED}} must not emit reference",
        );
        assert.ok(
            !hasEdge(graph, "src/lib.rs#negative_controls", "src/consts.rs#shadowed_val"),
            "local variable shadowed_val must shadow imported static",
        );
        assert.ok(
            !hasEdge(graph, "src/lib.rs#negative_controls", "src/consts.rs#NAMED_ARG"),
            "explicit named format arg NAMED_ARG = 123 must not reference const",
        );
    });

    test("RS-4: proc_macro_derive, derive, cfg_attr derive, proc_macro_attribute, attr exprs, and builtin skip", async () => {
        const graph = await buildAndLoad("rs-4-macros-attrs", {
            "Cargo.toml": '[workspace]\nmembers = ["my_macros", "app"]\n',
            "my_macros/Cargo.toml": [
                "[package]",
                'name = "my_macros"',
                'version = "0.1.0"',
                'edition = "2021"',
                "[lib]",
                "proc-macro = true",
                "",
            ].join("\n"),
            "my_macros/src/lib.rs": [
                "#[proc_macro_derive(MyDerive)]",
                "pub fn derive_my(input: u32) -> u32 { input }",
                "",
                "#[proc_macro_attribute]",
                "pub fn my_attr(_attr: u32, item: u32) -> u32 { item }",
                "",
            ].join("\n"),
            "app/Cargo.toml": [
                "[package]",
                'name = "app"',
                'version = "0.1.0"',
                'edition = "2021"',
                "[dependencies]",
                'my_macros = { path = "../my_macros" }',
                "",
            ].join("\n"),
            "app/src/defs.rs": [
                'pub const MY_CONST: &str = "default";',
                "pub fn my_parser(s: &str) -> &str { s }",
                "pub struct Debug;",
                "pub struct Clone;",
                "",
            ].join("\n"),
            "app/src/lib.rs": [
                "pub mod defs;",
                "use my_macros::{MyDerive, my_attr};",
                "use crate::defs::{MY_CONST, my_parser};",
                "",
                "#[derive(Debug, Clone, MyDerive)]",
                "pub struct First;",
                "",
                '#[cfg_attr(feature = "a", derive(MyDerive))]',
                "pub struct Second;",
                "",
                "#[my_attr(val = MY_CONST, parser = crate::defs::my_parser)]",
                "pub fn annotated() {}",
                "",
            ].join("\n"),
        });

        assert.ok(hasAnyEdgeFromPath(graph, "app/src/lib.rs", "my_macros/src/lib.rs#derive_my", "references"));
        assert.ok(hasAnyEdgeFromPath(graph, "app/src/lib.rs", "my_macros/src/lib.rs#my_attr", "references"));
        assert.ok(hasAnyEdgeFromPath(graph, "app/src/lib.rs", "app/src/defs.rs#MY_CONST", "references"));
        assert.ok(hasAnyEdgeFromPath(graph, "app/src/lib.rs", "app/src/defs.rs#my_parser", "references"));

        // Builtin derives Debug/Clone must NOT accidentally link to unrelated structs named Debug/Clone
        assert.ok(!hasAnyEdgeFromPath(graph, "app/src/lib.rs", "app/src/defs.rs#Debug"));
        assert.ok(!hasAnyEdgeFromPath(graph, "app/src/lib.rs", "app/src/defs.rs#Clone"));
    });

    test("RS-5: glob-imported enum variants link references -> Enum while preserving instance type flow", async () => {
        const graph = await buildAndLoad("rs-5-glob-enum", {
            "Cargo.toml": '[package]\nname = "enum_demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/color.rs": [
                "pub enum Color {",
                "    Red,",
                "    Rgb(u8, u8, u8),",
                "}",
                "impl Color {",
                "    pub fn color_method(&self) -> u8 { 1 }",
                "}",
                "",
            ].join("\n"),
            "src/lib.rs": [
                "pub mod color;",
                "use crate::color::Color::*;",
                "",
                "pub fn use_variants() -> u8 {",
                "    let c = Red;",
                "    let d = Rgb(1, 2, 3);",
                "    c.color_method() + d.color_method()",
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(
            hasEdge(graph, "src/lib.rs#use_variants", "src/color.rs#Color", "references"),
            "glob-imported unit/tuple variant must emit references -> Color",
        );
        assert.ok(
            hasEdge(graph, "src/lib.rs#use_variants", "src/color.rs#Color.color_method", "calls"),
            "glob-imported variant must preserve instance type flow to Color.color_method",
        );
    });

    test("RS-6: IntoIterator::Item and extension-trait receiver generic binding (without blanket-impl corruption)", async () => {
        const graph = await buildAndLoad("rs-6-iter-ext-trait", {
            "Cargo.toml": '[package]\nname = "iter_demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/model.rs": [
                "pub struct Elem { pub v: u32 }",
                "impl Elem {",
                "    pub fn get_v(&self) -> u32 { self.v }",
                "}",
                "pub struct MyIter { items: Vec<Elem> }",
                "impl MyIter {",
                "    pub fn new() -> Self { Self { items: Vec::new() } }",
                "}",
                "impl IntoIterator for MyIter {",
                "    type Item = Elem;",
                "    type IntoIter = std::vec::IntoIter<Elem>;",
                "    fn into_iter(self) -> Self::IntoIter { self.items.into_iter() }",
                "}",
                "pub trait VecExt<T> {",
                "    fn first_or_none(&self) -> Option<&T>;",
                "}",
                "impl<T> VecExt<T> for Vec<T> {",
                "    fn first_or_none(&self) -> Option<&T> { self.first() }",
                "}",
                "// Blanket impl negative control: must not overwrite Sink::Error",
                "pub trait Sink { type Error; fn emit(&self) -> Result<(), Self::Error>; }",
                "impl<S: Sink + ?Sized> Sink for Box<S> {",
                "    type Error = S::Error;",
                "    fn emit(&self) -> Result<(), Self::Error> { (**self).emit() }",
                "}",
                "",
            ].join("\n"),
            "src/lib.rs": [
                "pub mod model;",
                "use crate::model::{Elem, MyIter, VecExt};",
                "",
                "pub fn sum_iter() -> u32 {",
                "    let mut total = 0;",
                "    for x in MyIter::new() {",
                "        total += x.get_v();",
                "    }",
                "    total",
                "}",
                "",
                "pub fn first_val(v: Vec<Elem>) -> Option<u32> {",
                "    v.first_or_none().map(|i| i.get_v())",
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(
            hasEdge(graph, "src/lib.rs#sum_iter", "src/model.rs#Elem.get_v", "calls"),
            "for x in MyIter::new() must resolve IntoIterator::Item -> Elem.get_v",
        );
        assert.ok(
            hasEdge(graph, "src/lib.rs#first_val", "src/model.rs#Elem.get_v", "calls"),
            "impl<T> VecExt<T> for Vec<T> must bind T from Vec<Elem> receiver",
        );
    });

    test("RS-7: cfg_if!, lazy_static!, thread_local!, qualified bitflags!, and typesIn emits references (not calls)", async () => {
        const graph = await buildAndLoad("rs-7-block-macros", {
            "Cargo.toml": '[package]\nname = "macro_demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/helpers.rs": [
                "pub type Bits = u32;",
                "pub const CFG_CONST: u32 = 10;",
                "pub struct CfgStruct;",
                "pub fn cfg_helper() -> u32 { 1 }",
                "pub fn init_cache() -> u32 { 2 }",
                "",
            ].join("\n"),
            "src/macros_defs.rs": [
                "use crate::helpers::{Bits, CFG_CONST, CfgStruct, cfg_helper, init_cache};",
                "",
                "bitflags::bitflags! {",
                "    pub struct Flags: crate::helpers::Bits {",
                "        const READ = 1;",
                "    }",
                "}",
                "",
                "lazy_static::lazy_static! {",
                "    pub static ref CACHE: u32 = init_cache();",
                "}",
                "",
                "thread_local! {",
                "    pub static TLS_VAL: u32 = init_cache();",
                "}",
                "",
                "cfg_if::cfg_if! {",
                "    if #[cfg(unix)] {",
                "        pub fn run_cfg() -> u32 {",
                "            let _s = CfgStruct;",
                "            cfg_helper() + CFG_CONST",
                "        }",
                "    } else {",
                "        pub fn run_cfg() -> u32 { 0 }",
                "    }",
                "}",
                "",
                "custom_macro! { crate::helpers::CfgStruct, CFG_CONST }",
                "",
            ].join("\n"),
            "src/lib.rs": [
                "pub mod helpers;",
                "pub mod macros_defs;",
                "use crate::macros_defs::{CACHE, Flags, TLS_VAL, run_cfg};",
                "",
                "pub fn use_all() -> (u32, Flags) {",
                "    let _ = &*CACHE;",
                "    let _ = &TLS_VAL;",
                "    (run_cfg(), Flags::READ)",
                "}",
                "",
            ].join("\n"),
        });

        const nodeIds = new Set(graph.nodes.map((n) => n.id));
        assert.ok(nodeIds.has("src/macros_defs.rs#Flags"), "bitflags! with qualified repr must define Flags");
        assert.ok(nodeIds.has("src/macros_defs.rs#CACHE"), "lazy_static! must define CACHE");
        assert.ok(nodeIds.has("src/macros_defs.rs#TLS_VAL"), "thread_local! must define TLS_VAL");

        assert.ok(hasEdge(graph, "src/macros_defs.rs#run_cfg", "src/helpers.rs#cfg_helper", "calls"));
        assert.ok(hasEdge(graph, "src/macros_defs.rs#run_cfg", "src/helpers.rs#CFG_CONST", "references"));
        assert.ok(hasEdge(graph, "src/lib.rs#use_all", "src/macros_defs.rs#CACHE", "references"));
        assert.ok(hasEdge(graph, "src/lib.rs#use_all", "src/macros_defs.rs#Flags", "references"));
        assert.ok(hasEdge(graph, "src/lib.rs#use_all", "src/macros_defs.rs#run_cfg", "calls"));

        // typesIn fallback on custom_macro! must emit references, NOT calls
        assert.ok(
            !hasEdge(graph, "src/macros_defs.rs", "src/helpers.rs#CfgStruct", "calls"),
            "typesIn must not emit calls for types",
        );
        assert.ok(
            !hasEdge(graph, "src/macros_defs.rs", "src/helpers.rs#CFG_CONST", "calls"),
            "typesIn must not emit calls for constants",
        );
    });

    test("RS-8: Cargo workspace renamed dependency crate aliases (inline and subtable forms)", async () => {
        const graph = await buildAndLoad("rs-8-cargo-rename", {
            "Cargo.toml": '[workspace]\nmembers = ["core_lib", "util_lib", "consumer"]\n',
            "core_lib/Cargo.toml": '[package]\nname = "core-lib"\nversion = "0.1.0"\nedition = "2021"\n',
            "core_lib/src/lib.rs": [
                "pub struct CoreWidget;",
                "pub fn core_action() -> CoreWidget { CoreWidget }",
                "",
            ].join("\n"),
            "util_lib/Cargo.toml": '[package]\nname = "util-lib"\nversion = "0.1.0"\nedition = "2021"\n',
            "util_lib/src/lib.rs": ["pub const UTIL_FLAG: bool = true;", ""].join("\n"),
            "consumer/Cargo.toml": [
                "[package]",
                'name = "consumer"',
                'version = "0.1.0"',
                'edition = "2021"',
                "",
                "[dependencies]",
                'alias_pkg = { package = "core-lib", path = "../core_lib" }',
                "",
                "[dependencies.util-alias]",
                'package = "util-lib"',
                'path = "../util_lib"',
                "",
            ].join("\n"),
            "consumer/src/lib.rs": [
                "use alias_pkg::{CoreWidget, core_action};",
                "use util_alias::UTIL_FLAG;",
                "",
                "pub fn run() -> (CoreWidget, bool) {",
                "    (core_action(), UTIL_FLAG)",
                "}",
                "",
            ].join("\n"),
        });

        assert.ok(hasEdge(graph, "consumer/src/lib.rs#run", "core_lib/src/lib.rs#core_action", "calls"));
        assert.ok(hasEdge(graph, "consumer/src/lib.rs#run", "core_lib/src/lib.rs#CoreWidget", "references"));
        assert.ok(hasEdge(graph, "consumer/src/lib.rs#run", "util_lib/src/lib.rs#UTIL_FLAG", "references"));
    });
});

describe("Wave 5 Pillar 3 — Luau graph precision (LUAU-1..LUAU-6)", () => {
    test("LUAU-1: cast/paren unwrap & !isTopCallee leaf valueRef precision while preserving dot-table & standalone value refs", async () => {
        const graph = await buildAndLoad("luau-1-value-refs", {
            "src/Store.luau": [
                "local Store = {}",
                "Store.MAX_ITEMS = 100",
                "function Store.create()",
                "    return {}",
                "end",
                "function Store:flush()",
                "    return true",
                "end",
                "return Store",
                "",
            ].join("\n"),
            "src/FnOnly.luau": ["local function makeItem(v)", "    return v", "end", "return makeItem", ""].join("\n"),
            "src/Sub.luau": ["local Sub = {}", "function Sub.helper()", "    return 1", "end", "return Sub", ""].join(
                "\n",
            ),
            "src/Lib/init.luau": [
                "local Sub = require(script.Parent.Sub)",
                "local makeItem = require(script.Parent.FnOnly)",
                "return { Sub = Sub, makeItem = makeItem }",
                "",
            ].join("\n"),
            "src/Caller.luau": [
                "local Store = require(script.Parent.Store)",
                "local Lib = require(script.Parent.Lib)",
                "local Caller = {}",
                "function Caller.castCall()",
                "    local _ = (Store :: any).create()",
                "end",
                "function Caller.topCalleeLeaf()",
                "    Lib.makeItem(1)",
                "    Lib.Sub.helper()",
                "end",
                "function Caller.standaloneRef()",
                "    local s = Store",
                "    return s",
                "end",
                "function Caller.readConst()",
                "    return Store.MAX_ITEMS",
                "end",
                "return Caller",
                "",
            ].join("\n"),
        });

        // Bug 1b: parenthesized cast `(Store :: any).create()` resolves call without spurious Store table valueRef
        assert.ok(hasEdge(graph, "src/Caller.luau#castCall", "src/Store.luau#create", "calls"));
        assert.ok(
            !hasEdge(graph, "src/Caller.luau#castCall", "src/Store.luau#Store", "references"),
            "(Store :: any).create() must unwrap cast/parens and not emit spurious references -> Store",
        );

        // Bug 1d: called leaf `Lib.makeItem(1)` & `Lib.Sub.helper()` emit calls (NOT bogus leaf references)
        assert.ok(hasEdge(graph, "src/Caller.luau#topCalleeLeaf", "src/FnOnly.luau#makeItem", "calls"));
        assert.ok(
            !hasEdge(graph, "src/Caller.luau#topCalleeLeaf", "src/FnOnly.luau#makeItem", "references"),
            "called leaf Lib.makeItem(1) must not emit valueRef references edge",
        );
        assert.ok(hasEdge(graph, "src/Caller.luau#topCalleeLeaf", "src/Sub.luau#helper", "calls"));
        assert.ok(
            !hasEdge(graph, "src/Caller.luau#topCalleeLeaf", "src/Sub.luau#helper", "references"),
            "called leaf Lib.Sub.helper() must not emit valueRef references edge",
        );
        // Preserved per luau-lsp semantics: barrel submodule ref and standalone/constant value refs
        assert.ok(hasEdge(graph, "src/Caller.luau#topCalleeLeaf", "src/Sub.luau#Sub", "references"));
        assert.ok(hasEdge(graph, "src/Caller.luau#standaloneRef", "src/Store.luau#Store", "references"));
        assert.ok(hasEdge(graph, "src/Caller.luau#readConst", "src/Store.luau#MAX_ITEMS", "references"));
    });

    test("LUAU-2 & LUAU-3: untyped params, same-named local tables, self:unknown, and plain local tables never leak cross-file", async () => {
        const graph = await buildAndLoad("luau-2-3-no-leak", {
            "src/Pkg/Value.luau": ["local function Value(v)", "    return v", "end", "return Value", ""].join("\n"),
            "src/Pkg/Scope.luau": [
                "local Scope = {}",
                "Scope.__index = Scope",
                "function Scope.new()",
                "    return setmetatable({}, Scope)",
                "end",
                "function Scope:cleanup()",
                "    return true",
                "end",
                "function Scope:publicComputeValue()",
                "    return 42",
                "end",
                "return Scope",
                "",
            ].join("\n"),
            "src/Pkg/init.luau": [
                "local Lib = {}",
                "Lib.Value = require(script.Value)",
                "Lib.Scope = require(script.Scope)",
                "return Lib",
                "",
            ].join("\n"),
            "src/Other.luau": [
                "local Other = {}",
                "function Other.uniqueHelper()",
                "    return 1",
                "end",
                "function Other:unknownMethod()",
                "    return 2",
                "end",
                "return Other",
                "",
            ].join("\n"),
            "src/Consumer.luau": [
                "local Consumer = {}",
                "Consumer.__index = Consumer",
                "function Consumer.useParam(x)",
                "    x.Value()",
                "    x:cleanup()",
                "end",
                "function Consumer.useLocalBarrelName()",
                "    local Lib = { Value = function() return 0 end }",
                "    return Lib.Value()",
                "end",
                "function Consumer:useSelfAndPlainTable()",
                "    self:unknownMethod()",
                "    local t = {}",
                "    t.uniqueHelper()",
                "    t:unknownMethod()",
                "end",
                "function Consumer.useColonFallback(obj)",
                "    return obj:publicComputeValue()",
                "end",
                "return Consumer",
                "",
            ].join("\n"),
        });

        // LUAU-2: untyped param must NOT link to barrel exports
        assert.ok(!hasEdge(graph, "src/Consumer.luau#useParam", "src/Pkg/Value.luau#Value"));
        assert.ok(!hasEdge(graph, "src/Consumer.luau#useParam", "src/Pkg/Scope.luau#cleanup"));

        // LUAU-2: local variable sharing barrel table name must NOT link to barrel
        assert.ok(!hasEdge(graph, "src/Consumer.luau#useLocalBarrelName", "src/Pkg/Value.luau#Value"));

        // LUAU-3: self:unknownMethod and plain local table t.uniqueHelper / t:unknownMethod must NOT leak
        assert.ok(!hasEdge(graph, "src/Consumer.luau#useSelfAndPlainTable", "src/Other.luau#unknownMethod"));
        assert.ok(!hasEdge(graph, "src/Consumer.luau#useSelfAndPlainTable", "src/Other.luau#uniqueHelper"));

        // LUAU-3 positive preservation: untyped colon call on unique exported compound method still resolves
        assert.ok(
            hasEdge(graph, "src/Consumer.luau#useColonFallback", "src/Pkg/Scope.luau#publicComputeValue", "calls"),
        );
    });

    test("LUAU-4 & LUAU-5: private/nested cross-file filter, per-barrel isolation, and module-table-as-arg precision", async () => {
        const graph = await buildAndLoad("luau-4-5-visibility-args", {
            "src/Mod.luau": [
                "local Mod = {}",
                "local function privateHelper()",
                "    return 1",
                "end",
                "function Mod.new()",
                "    return {}",
                "end",
                "return Mod",
                "",
            ].join("\n"),
            "src/FnMod.luau": ["local function fn(x)", "    return x", "end", "return fn", ""].join("\n"),
            "src/BarrelA/Alpha.luau": [
                "local Alpha = {}",
                "function Alpha.alphaOnly()",
                "    return 1",
                "end",
                "return Alpha",
                "",
            ].join("\n"),
            "src/BarrelA/init.luau": ["return { Alpha = require(script.Alpha) }", ""].join("\n"),
            "src/BarrelB/Beta.luau": [
                "local Beta = {}",
                "function Beta.betaOnly()",
                "    return 2",
                "end",
                "return Beta",
                "",
            ].join("\n"),
            "src/BarrelB/init.luau": ["return { Beta = require(script.Beta) }", ""].join("\n"),
            "src/App.luau": [
                "local Mod = require(script.Parent.Mod)",
                "local fnMod = require(script.Parent.FnMod)",
                "local BarrelA = require(script.Parent.BarrelA)",
                "local BarrelB = require(script.Parent.BarrelB)",
                "local App = {}",
                "local function inspect(x) return x end",
                "local function run(f) return f(1) end",
                "function App.check()",
                "    Mod.privateHelper()",
                "    BarrelA.betaOnly()",
                "    BarrelB.alphaOnly()",
                "    inspect(Mod)",
                "    run(fnMod)",
                "end",
                "return App",
                "",
            ].join("\n"),
        });

        // LUAU-4: unexported cross-file privateHelper must NOT resolve
        assert.ok(!hasEdge(graph, "src/App.luau#check", "src/Mod.luau#privateHelper"));

        // LUAU-4: BarrelA and BarrelB must NOT cross-leak barrelSymbols
        assert.ok(!hasEdge(graph, "src/App.luau#check", "src/BarrelB/Beta.luau#betaOnly"));
        assert.ok(!hasEdge(graph, "src/App.luau#check", "src/BarrelA/Alpha.luau#alphaOnly"));

        // LUAU-5: table module as arg emits references -> Mod (NOT calls -> Mod.new)
        assert.ok(hasEdge(graph, "src/App.luau#check", "src/Mod.luau#Mod", "references"));
        assert.ok(!hasEdge(graph, "src/App.luau#check", "src/Mod.luau#new", "calls"));

        // LUAU-5: function-returning module as arg still emits calls -> fnMod#fn
        assert.ok(hasEdge(graph, "src/App.luau#check", "src/FnMod.luau#fn", "calls"));
    });

    test("LUAU-6: for-loop & local-fn shadowing, unmapped Other.TypeName guard, and @alias src/ guard", async () => {
        const graph = await buildAndLoad("luau-6-shadow-types-alias", {
            "src/Mod.luau": ["local Mod = {}", "function Mod:run()", "    return 1", "end", "return Mod", ""].join(
                "\n",
            ),
            "src/Types.luau": ["export type RemoteType = { id: number }", "return {}", ""].join("\n"),
            "src/App.luau": [
                "local Mod = require(script.Parent.Mod)",
                'local Ext = require("@external_dep/Types")',
                "export type MyType = { a: number }",
                "local App = {}",
                "function App.loopShadow(items: { any })",
                "    for _, Mod in items do",
                "        Mod:run()",
                "    end",
                "end",
                "function App.fnShadow()",
                "    local function Mod()",
                "        return 0",
                "    end",
                "    return Mod()",
                "end",
                "function App.typeGuard(x: Other.MyType)",
                "    return x",
                "end",
                "return App",
                "",
            ].join("\n"),
        });

        // for-loop variable Mod shadows required Mod
        assert.ok(!hasEdge(graph, "src/App.luau#loopShadow", "src/Mod.luau#run"));
        assert.ok(!hasEdge(graph, "src/App.luau#loopShadow", "src/Mod.luau#Mod"));

        // nested local function Mod() shadows required Mod
        assert.ok(!hasEdge(graph, "src/App.luau#fnShadow", "src/Mod.luau#Mod"));
        assert.ok(!hasEdge(graph, "src/App.luau#fnShadow", "src/Mod.luau#run"));

        // Unmapped Other.MyType must NOT resolve to same-file MyType
        assert.ok(!hasEdge(graph, "src/App.luau#typeGuard", "src/App.luau#MyType"));

        // Unconfigured @external_dep/Types must NOT collide with local src/Types.luau
        assert.ok(!hasEdge(graph, "src/App.luau", "src/Types.luau", "imports"));
    });

    test("LUAU-7: DI chunkParam resolves barrel calls while inner param/local shadows stay guarded", async () => {
        const graph = await buildAndLoad("luau-7-di-chunk-param", {
            "src/Shared/Util/Table.luau": [
                "local Table = {}",
                "function Table.freezeDeep(t)",
                "    return t",
                "end",
                "return Table",
                "",
            ].join("\n"),
            "src/Shared/Util/init.luau": ["local Table = require(script.Table)", "return { Table = Table }", ""].join(
                "\n",
            ),
            "src/init.luau": [
                "local Shared = script:WaitForChild('Shared')",
                "local App = {",
                "    Util = require(Shared:WaitForChild('Util')),",
                "}",
                "return App",
                "",
            ].join("\n"),
            "src/Commands/Kick.luau": [
                "return function(app)",
                "    function app.kickPlayer(ctx, target)",
                "        return app.Util.Table.freezeDeep(target)",
                "    end",
                "    function app.shadowedByParam(app)",
                "        return app.Util.Table.freezeDeep(app)",
                "    end",
                "    function app.shadowedByLocal()",
                "        local app = { Util = { Table = { freezeDeep = function(v) return v end } } }",
                "        return app.Util.Table.freezeDeep({})",
                "    end",
                "end",
                "",
            ].join("\n"),
        });

        assert.ok(
            hasEdge(graph, "src/Commands/Kick.luau#kickPlayer", "src/Shared/Util/Table.luau#freezeDeep", "calls"),
        );
        assert.ok(!hasEdge(graph, "src/Commands/Kick.luau#shadowedByParam", "src/Shared/Util/Table.luau#freezeDeep"));
        assert.ok(!hasEdge(graph, "src/Commands/Kick.luau#shadowedByLocal", "src/Shared/Util/Table.luau#freezeDeep"));
    });
});
