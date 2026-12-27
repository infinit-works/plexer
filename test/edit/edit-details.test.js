import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { applyMultiFilePatch } from "../../src/edit/patch.js";
import { runStructuralRefactor } from "../../src/edit/refactor.js";
import { applyPlexerRename } from "../../src/edit/rename.js";
import { findAstIdentifierRanges } from "../../src/graph/ast-guard.js";
import { buildGraph } from "../../src/graph/build.js";
import { writeFiles } from "../helpers/fixture.js";
import { CLI_PATH, makeTrackedTempDir } from "../helpers/git-fixture.js";

async function repoOf(t, files) {
    const repo = makeTrackedTempDir(t, "plexer-edit-details-");
    writeFiles(repo, files);
    await buildGraph(repo);
    return { repo, read: (path) => readFileSync(join(repo, path), "utf8") };
}

describe("edits put text in the right place", () => {
    it("inserts after the line that a multi-file patch names", async (t) => {
        const { repo, read } = await repoOf(t, { "a.js": "a();\nb();\nc();\n", "b.js": "x();" });
        const result = await applyMultiFilePatch(repo, [
            { target: "a.js:L1", mode: "insert-after", body: "one();\ntwo();" },
            { target: "a.js:L3", mode: "insert-after", body: "last();" },
            { target: "b.js:L1", mode: "insert-after", body: "y();" },
        ]);
        assert.equal(result.ok, true, result.error);
        assert.equal(read("a.js"), "a();\none();\ntwo();\nb();\nc();\nlast();\n");
        assert.equal(read("b.js"), "x();\ny();");
    });

    it("removes every folder it made when it undoes a split", async (t) => {
        const { repo } = await repoOf(t, {
            "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n',
            "a.js": "export const a = () => 1;\nexport const b = () => 2;\n",
            "a.test.js":
                'import { a } from "./a.js";\nimport test from "node:test";\ntest("a", () => { a(); throw new Error("no"); });\n',
        });
        const result = await runStructuralRefactor(repo, "split-file", ["a.js", "new/deep/b.js"], {
            symbols: "a",
            apply: true,
            test: true,
            rollbackOnFail: true,
        });
        assert.equal(result.ok, false);
        assert.equal(existsSync(join(repo, "new")), false);
    });

    it("renames a Python parameter that is the key of a dictionary", async (t) => {
        const { repo, read } = await repoOf(t, {
            "a.py": "def f(key, v):\n    return {key: v, 'key': key}\n",
            "b.js": "export function g(key, v) {\n    return { key: v, other: key };\n}\n",
        });
        for (const target of ["a.py:f", "b.js:g"]) {
            const result = await runStructuralRefactor(repo, "change-signature", [target], {
                renameParam: "key:name",
                apply: true,
            });
            assert.equal(result.ok, true, result.error);
        }
        assert.equal(read("a.py"), "def f(name, v):\n    return {name: v, 'key': name}\n");
        assert.match(read("b.js"), /\{ key: v, other: name \}/);
    });

    it("keeps the indentation of an import whose names all move", async (t) => {
        const { repo, read } = await repoOf(t, {
            "a.js": "export const a = () => 1;\nexport const b = () => 2;\n",
            "c.js": '  import { a } from "./a.js";\n  a();\n',
        });
        const result = await runStructuralRefactor(repo, "split-file", ["a.js", "z.js"], { symbols: "a", apply: true });
        assert.equal(result.ok, true, result.error);
        assert.equal(read("c.js"), '  import { a } from "./z.js";\n  a();\n');
    });

    it("rewrites require in a caller of another file type, in a new process", async (t) => {
        const { repo, read } = await repoOf(t, {
            "a.ts": "export const a = () => 1;\nexport const b = () => 2;\n",
            "c.jsx": 'const { a } = require("./a");\na();\n',
        });
        const args = [CLI_PATH, "refactor", "split-file", "a.ts", "z.ts", "--symbols", "a", "--apply"];
        const run = spawnSync(process.execPath, args, {
            cwd: repo,
            encoding: "utf8",
            env: { ...process.env, PLEXER_NO_DAEMON: "1" },
        });
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.match(read("c.jsx"), /require\("\.\/z"\)/);
    });

    it("does not take the parameter of an arrow function for the variable outside it", async () => {
        const text = "const x = 1;\nconst f = (x) => x + 1;\nconst g = ({ x }, y = x) => x;\nuse(x);\n";
        const ranges = await findAstIdentifierRanges("a.ts", text, "x");
        assert.deepEqual(
            ranges.map(({ line }) => line),
            [1, 4],
        );
    });
});

describe("change-signature changes every call that the index knows, or nothing", () => {
    const changed = async (t, files, target, options = { addParam: "x int", passArg: "1" }) => {
        const { repo, read } = await repoOf(t, files);
        return {
            ...(await runStructuralRefactor(repo, "change-signature", [target], { apply: true, ...options })),
            read,
        };
    };

    it("follows the method calls of Go", async (t) => {
        const result = await changed(
            t,
            {
                "go.mod": "module m\n",
                "a.go": 'package m\n\ntype Mux struct{}\n\nfunc (mx *Mux) next(p string) string { return p }\n\nfunc use(mx *Mux) { mx.next(mx.next("a")) }\n',
                "b.go": 'package m\n\ntype Other struct{}\n\nfunc (o *Other) next(p string) string { return p }\n\nfunc both(mx *Mux, o *Other) {\n\tmx.next("b")\n\to.next("b")\n}\n',
            },
            "a.go:Mux.next",
        );
        assert.equal(result.ok, true, result.error);
        assert.match(result.read("a.go"), /next\(p string, x int\).*mx\.next\(mx\.next\("a", 1\), 1\)/s);
        assert.match(result.read("b.go"), /mx\.next\("b", 1\)\n\to\.next\("b"\)/);
    });

    it("leaves out the receiver of a Rust method, also after type parameters", async (t) => {
        const result = await changed(
            t,
            {
                "Cargo.toml": '[package]\nname = "m"\n',
                "src/lib.rs":
                    "pub struct Set;\nimpl Set {\n    pub fn has<P: AsRef<str>>(&'a self, p: P) -> bool { true }\n}\npub fn both(s: Set) -> bool {\n    s.has(1) && Set::has(&s, 2)\n}\nfn all(s: Set) {\n    assert!(s.has(3));\n}\n",
            },
            "src/lib.rs:Set.has",
            { addParam: "x: u8", passArg: "7" },
        );
        assert.equal(result.ok, true, result.error);
        assert.match(result.read("src/lib.rs"), /\(&'a self, p: P, x: u8\)/);
        assert.match(result.read("src/lib.rs"), /assert!\(s\.has\(3, 7\)\)/);
        assert.match(result.read("src/lib.rs"), /s\.has\(1, 7\) && Set::has\(&s, 2, 7\)/);
    });

    it("changes nothing when it can't change a call", async (t) => {
        const a = "export function cost(a) {\n    return a;\n}\n";
        const result = await changed(
            t,
            {
                "a.js": a,
                "b.js": 'import { cost } from "./a.js";\nexport const all = (args) => cost.apply(null, args);\n',
            },
            "a.js:cost",
            { addParam: "x", passArg: "1" },
        );
        if (result.ok)
            assert.ok(
                result.warnings.some((text) => text.includes("b.js:L2")),
                JSON.stringify(result),
            );
        else assert.equal(result.read("a.js"), a);
    });

    it("refuses a getter, and a new parameter that no caller of Go would pass", async (t) => {
        const getter = await changed(t, { "a.ts": "export class A {\n    get b() { return 1; }\n}\n" }, "a.ts:A.b", {
            addParam: "x",
        });
        assert.equal(getter.ok, false);
        assert.match(getter.error, /getter or setter/);
        const go = "package m\n\nfunc one(a int) {}\n\nfunc two() { one(1) }\n";
        const missing = await changed(t, { "go.mod": "module m\n", "a.go": go }, "a.go:one", { addParam: "x int" });
        assert.equal(missing.ok, false);
        assert.match(missing.error, /--pass-arg/);
        assert.equal(missing.read("a.go"), go);
    });

    it("takes the name as it is written before another spelling", async (t) => {
        const go = "package m\n\nfunc Chain(a int) {}\n\nfunc chain(a int) {}\n\nfunc two() { chain(1) }\n";
        const result = await changed(t, { "go.mod": "module m\n", "a.go": go }, "a.go:chain");
        assert.equal(result.ok, true, result.error);
        assert.match(result.read("a.go"), /func Chain\(a int\) .*func chain\(a int, x int\).*chain\(1, 1\)/s);
    });

    it("keeps all arguments for a rest parameter, and puts the new one before it", async (t) => {
        const js = await changed(
            t,
            { "a.js": "export function log(a, ...rest) {\n    return rest;\n}\nlog(1, 2, 3);\nlog(1);\n" },
            "a.js:log",
            { addParam: "x", passArg: "9" },
        );
        assert.equal(js.ok, true, js.error);
        assert.match(js.read("a.js"), /log\(a, x, \.\.\.rest\).*log\(1, 9, 2, 3\);\nlog\(1, 9\);/s);
        const go = "package m\n\nfunc cw(a int, args ...any) {}\n\nfunc two() {\n\tcw(1, 2, 3)\n\tcw(1)\n}\n";
        const result = await changed(t, { "go.mod": "module m\n", "a.go": go }, "a.go:cw");
        assert.equal(result.ok, true, result.error);
        assert.match(result.read("a.go"), /cw\(a int, x int, args \.\.\.any\).*cw\(1, 1, 2, 3\)\n\tcw\(1, 1\)/s);
    });

    it("takes the function of two things with one name", async (t) => {
        const go = "package m\n\ntype S struct{ chain int }\n\nfunc chain(a int) {}\n\nfunc two() { chain(1) }\n";
        const result = await changed(t, { "go.mod": "module m\n", "a.go": go }, "a.go:chain");
        assert.equal(result.ok, true, result.error);
    });

    it("names an interface that asks for the method", async (t) => {
        const go = "package m\n\ntype R interface{ With(a int) }\n\ntype M struct{}\n\nfunc (m *M) With(a int) {}\n";
        const result = await changed(t, { "go.mod": "module m\n", "a.go": go }, "a.go:M.With");
        assert.equal(result.ok, true, result.error);
        assert.match(result.warnings.join(), /a\.go:L3 R\.With/);
    });

    it("changes nothing when two methods with the name are called on one line", async (t) => {
        const go =
            "package m\n\ntype A struct{}\n\nfunc (a *A) next(p int) {}\n\ntype B struct{}\n\nfunc (b *B) next(p int) {}\n\nfunc two(a *A, b *B) { a.next(1); b.next(2) }\n";
        const result = await changed(t, { "go.mod": "module m\n", "a.go": go }, "a.go:A.next");
        assert.equal(result.ok, false);
        assert.match(result.error, /by hand: a\.go:L11/);
        assert.equal(result.read("a.go"), go);
    });
});

describe("rename follows one definition, also when others have its name", () => {
    async function renamed(t, files, target) {
        const root = makeTrackedTempDir(t);
        writeFiles(root, files);
        await buildGraph(root);
        const result = await applyPlexerRename(root, target, "start", { dryRun: false });
        return { ...result, text: (path) => readFileSync(join(root, path), "utf8") };
    }

    it("in Rust, where a type has a method with the name", async (t) => {
        const code =
            "fn run(x: u8) -> u8 {\n    x\n}\nstruct A;\nimpl A {\n    fn run(x: u8) -> u8 {\n        run(x)\n    }\n" +
            "    fn go(&self) -> u8 {\n        Self::run(1) + A::run(2)\n    }\n}\n";
        const result = await renamed(t, { "Cargo.toml": '[package]\nname = "d"\n', "src/d.rs": code }, "src/d.rs:run");
        assert.equal(result.ok, true, result.error);
        const expected = code.replace("fn run(x: u8) -> u8 {\n    x", "fn start(x: u8) -> u8 {\n    x");
        assert.equal(result.text("src/d.rs"), expected.replace("        run(x)", "        start(x)"));
    });

    it("in Python, where a method and a nested function have the name", async (t) => {
        const code =
            "def run(x):\n    return x\n\n\nclass A:\n    def run(self, x):\n        return run(x)\n\n\n" +
            "def mk():\n    def run():\n        return 2\n\n    return run()\n";
        const result = await renamed(t, { "b.py": code }, "b.py:run");
        assert.equal(result.ok, true, result.error);
        const expected = code
            .replace("def run(x)", "def start(x)")
            .replace("        return run(x)", "        return start(x)");
        assert.equal(result.text("b.py"), expected);
    });

    it("in JavaScript, where a nested function has the name", async (t) => {
        const code =
            "export function run(x) {\n    return x;\n}\nexport function mk() {\n    function run() {\n        return 2;\n    }\n" +
            "    return run();\n}\nrun(1);\n";
        const result = await renamed(t, { "b.js": code }, "b.js:run");
        assert.equal(result.ok, true, result.error);
        const expected = code.replace("export function run", "export function start").replace("\nrun(1)", "\nstart(1)");
        assert.equal(result.text("b.js"), expected);
    });

    it("of a Go method: the declaration, the calls that the index knows, and nothing of other types", async (t) => {
        const code = [
            "package m",
            'import "strings"',
            "type A struct{ n int }",
            "",
            "func (a *A) Len(x int) int { return x }",
            "",
            "func two(a *A, r *strings.Reader) int {",
            "\treturn a.Len(1) +",
            "\t\tr.Len()",
            "}",
            "",
        ].join("\n");
        const result = await renamed(t, { "go.mod": "module m\n", "a.go": code }, "a.go:A.Len");
        assert.equal(result.ok, true, result.error);
        assert.equal(result.text("a.go"), code.replace(") Len(x", ") start(x").replace("a.Len(1)", "a.start(1)"));
        assert.match(result.warnings.join(), /a\.go:L9/);
    });

    it("of a Rust method, without the field of the same name", async (t) => {
        const code =
            "struct A {\n    run: u8,\n}\nimpl A {\n    fn run(&self) -> u8 {\n        self.run\n    }\n}\n" +
            "fn two(a: &A) -> u8 {\n    a.run() + a.run\n}\n";
        const result = await renamed(
            t,
            { "Cargo.toml": '[package]\nname = "d"\n', "src/d.rs": code },
            "src/d.rs:A.run",
        );
        assert.equal(result.ok, true, result.error);
        assert.equal(result.text("src/d.rs"), code.replace("fn run", "fn start").replace("a.run()", "a.start()"));
    });
});
