/** What counts as usable from outside, in each language. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractAnyFile } from "../../src/graph/extract-any.js";
import { warmGrammars } from "../../src/graph/grammars.js";

const CASES = [
    [
        "a.ts",
        "export function yes() {}\nfunction no() {}\nexport class Yes2 { m() {} }\nexport { late as yes3 };\nfunction late() {}\nexport default () => 1;",
        "yes Yes2 Yes2.m late default",
    ],
    [
        "a.js",
        "exports.yes = function () {};\nmodule.exports.YES = 1;\nfunction no() {}\nfunction yes2() {}\nmodule.exports = { yes2 };\nfunction no2() { exports.yes3 = () => 1; }",
        "yes YES yes2 no2.yes3",
    ],
    [
        "a.py",
        "def yes(): pass\ndef _no(): pass\nclass Yes:\n    LIMIT: int = 1\n    def _no(self): pass\n",
        "yes Yes Yes.LIMIT",
    ],
    [
        "a.go",
        "package a\nfunc Yes() {}\nfunc no() {}\ntype T struct { X int; y int }\nfunc (t T) Z() {}\nfunc (t *T) w() {}\n",
        "Yes T T.X T.Z",
    ],
    [
        "a.java",
        "public class A { int no; public int yes; protected void sub() {} void no2() {}\n interface I { void i(); private void no3() {} }\n enum E { X } }\nclass B {}",
        "A A.yes A.sub A.I.i A.E.X",
    ],
    [
        "a.kt",
        "class A(val x: Int, private val no: Int) { fun yes() {}\n private fun no2() {}\n internal fun no3() {}\n protected fun no4() {} }",
        "A A.x A.yes",
    ],
    [
        "a.swift",
        "class A { func yes() {}\n private func no() {}\n fileprivate func no2() {}\n public var f = 1 }",
        "A A.yes A.f",
    ],
    [
        "a.php",
        "<?php\nclass A { protected function no2() {} function yes2() {} private function no3() {} }\nfunction yes() {}",
        "A A.yes2 yes",
    ],
    [
        "a.r",
        "#' Doc\n#' @export\nyes <- function() 1\n#' Only a doc\nno <- function() 1\nyes2 <- function() 1\n.no2 <- function() 1\nK <- R6Class('K', public = list(f = function() 1), private = list(no3 = function() 2))",
        "yes yes2 K K.f",
    ],
    [
        "a.rs",
        "pub fn yes() {}\nfn no() {}\npub(crate) fn yes2() {}\n#[macro_export]\nmacro_rules! m { () => {} }\nmacro_rules! no2 { () => {} }\npub trait T { fn t(&self); }\nstruct S;\nimpl T for S { fn t(&self) { fn no3() {} } }\nimpl S { fn no4(&self) {} }",
        "yes yes2 m T T.t S.t",
    ],
    [
        "a.c",
        "static int no(void) { return 1; }\nint yes(void) { return 1; }\nstatic int *no2(void) { return 0; }\nstruct yes2 { int y; };",
        "yes yes2",
    ],
    [
        "a.cpp",
        "namespace { int no() { return 1; } }\nnamespace n { int yes() { return 1; } }\nclass A { void no2() {}\npublic: void p() {}\nprivate: void no3() {} };\nstruct S { void a() {} };\ntemplate <class T> static T no4() { return 1; }",
        "n yes A A.p S S.a",
    ],
    [
        "a.cs",
        "public class A { int no; private int no2; public int Yes { get; set; } protected void Q() {} internal void I() {} void No3() {} private protected void No4() {} }\ninterface J { void M(); }",
        "A A.Yes A.Q A.I J J.M",
    ],
    [
        "a.rb",
        "class A\n  def yes; end\n  private\n  def no; end\n  class B\n    def yes; end\n    private def no; end\n    def no2; end\n    private :no2\n  end\n  def no3; end\n  public\n  def yes2; end\nend",
        "A A.yes B B.yes A.yes2",
    ],
    ["a.scala", "class A { private def no() = 1\n def yes() = 2 }\nprivate object O { def z() = 1 }", "A A.yes O.z"],
    ["a.dart", "class _No { void _no() {}\n void c() {} }\nint _no2() => 1;\nint yes() => 2;", "_No.c yes"],
    [
        "a.zig",
        "pub fn yes() void {}\nfn no() void {}\npub const S = struct { pub fn c() void {}\n fn d() void {} };",
        "yes S S.c",
    ],
    [
        "a.ex",
        "defmodule A do\n  def yes, do: 1\n  defp no, do: 2\n  defmacro c, do: 3\n  defmacrop no2, do: 4\nend",
        "A A.yes A.c",
    ],
    [
        "a.sol",
        "contract A { uint private no; function yes() public {}\n function no2() internal {}\n function e() external {} }",
        "A A.yes A.e",
    ],
    ["a.gleam", "pub fn yes() { 1 }\nfn no() { 2 }", "yes"],
    [
        "a.m",
        "@implementation A\n- (void)x {}\n@end\nstatic int no(void) { return 1; }\nint yes(void) { return 1; }",
        "A A.x yes",
    ],
];

await warmGrammars(CASES.map(([file]) => file));

for (const [file, source, expected] of CASES) {
    test(`${file.slice(2)}: what code elsewhere can use`, () => {
        const exported = extractAnyFile(file, source)
            .nodes.filter((node) => node.kind !== "file" && node.exported)
            .map((node) => node.id.slice(file.length + 1));
        assert.deepEqual(exported.sort(), expected.split(" ").sort());
    });
}
