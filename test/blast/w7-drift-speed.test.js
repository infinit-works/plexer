import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { describeBreak, findBreaks } from "../../src/blast/breaks.js";
import { findBrokenUses, readEdit } from "../../src/blast/broken-uses.js";
import { _clearTreeLru, _treeLruStats, Project } from "../../src/blast/project.js";
import { unfitShapes } from "../../src/blast/shape-fit.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammars } from "../../src/graph/grammars.js";

const dirs = [];

async function makeRepo(files) {
    const root = mkdtempSync(join(tmpdir(), "plexer-w7-drift-"));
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

describe("Wave 7 Track 3: Crash guard & OPT-1..3 latency/cache guarantees", () => {
    test("shape-fit within() null guard prevents TypeError when caller tree is null", async () => {
        const files = {
            "src/types.ts": "export interface Props { label: string; }\n",
            "src/view.tsx": 'import type { Props } from "./types";\nexport const p: Props = { label: "ok" };\n',
        };
        const root = await makeRepo(files);
        const beforeText = files["src/types.ts"];
        const afterText = "export interface Props { label: string; id: number; }\n";
        const edit = readEdit(root, "src/types.ts", beforeText, afterText);
        edit.project.readUsers("src/types.ts", edit.names, [], [], []);
        const [before, after] = [beforeText, afterText].map((t) => edit.project.with("src/types.ts", t));
        // Simulate unwarmed .tsx grammar where `before.tree("src/view.tsx")` returns null.
        const origTree = before.tree.bind(before);
        before.tree = (p) => (p === "src/view.tsx" ? null : origTree(p));
        const typeNode = before.files.get("src/types.ts").nodes.find((n) => n.name === "Props");
        const hits = unfitShapes(before, after, "src/view.tsx", [
            { node: typeNode, added: ["id"], removed: [], members: ["label"], count: 2, tsNarrowedProps: new Map() },
        ]);
        assert.ok(Array.isArray(hits));
    });

    test("OPT-1: narrowed barrel expansion excludes unnamed barrels/files while preserving 2-hop recall", async () => {
        const files = {
            "src/core.ts": [
                "export class Engine {",
                "  static new(host: string) { return new Engine(); }",
                "}",
                "export function connect(host: string): void {}",
                "",
            ].join("\n"),
            "src/mid.ts": 'export { connect as dial, Engine } from "./core";\n',
            "src/index.ts": 'export * from "./mid";\n',
            "src/unrelated.ts": [
                'import * as api from "./index";',
                "export type LocalHelper = { x: number };",
                "export const v = new Map();",
                "export function make() { return api; }",
                "",
            ].join("\n"),
            "src/app.ts": ['import { dial } from "./index";', 'dial("localhost");', ""].join("\n"),
        };
        const root = await makeRepo(files);
        const beforeText = files["src/core.ts"];
        const afterText = beforeText.replace("connect(host: string)", "connect(host: string, port: number)");
        writeFileSync(join(root, "src/core.ts"), afterText);
        const edit = readEdit(root, "src/core.ts", beforeText, afterText);
        const broken = findBrokenUses(edit);
        assert.ok(broken.some((b) => b.file === "src/app.ts" && b.line === 2));
        // `src/index.ts` (unnamed `export *`) and `src/unrelated.ts` (doesn't mention `connect`/`dial`) must NOT bloat users.
        assert.ok(
            !edit.project.users.includes("src/index.ts"),
            `unexpected unnamed barrel in users: ${edit.project.users}`,
        );
        assert.ok(
            !edit.project.users.includes("src/unrelated.ts"),
            `unexpected unrelated file in users: ${edit.project.users}`,
        );
    });

    test("OPT-2: pure top-level addition early-exits with 0 users without skipping overload/member breaks", async () => {
        const files = {
            "src/api.ts": "export function run(x: number): number { return x; }\n",
            "src/use.ts": 'import { run } from "./api";\nexport const out = run(1);\n',
        };
        const root = await makeRepo(files);
        // Pure top-level addition -> early exit with 0 users and 0 breaks.
        const addedText = `${files["src/api.ts"]}export function brandNewHelper(a: string): string { return a; }\n`;
        const edit = readEdit(root, "src/api.ts", files["src/api.ts"], addedText);
        const res = findBrokenUses(edit);
        assert.deepEqual(res, []);
        assert.deepEqual(edit.project.users, []);

        // Adding a narrower overload to an existing function must NOT early-exit!
        const overloadText = [
            "export function run(x: string): string;",
            "export function run(x: number | string): number | string { return x; }",
            "",
        ].join("\n");
        const ovBroken = await breaksIn(files, "src/api.ts", overloadText);
        assert.ok(
            ovBroken.some((b) => b.includes("src/use.ts:L2")),
            `expected overload break, got ${JSON.stringify(ovBroken)}`,
        );
    });

    test("OPT-3: bounded 64-entry (path, hash) tree LRU reuses ASTs across edits and invalidates cleanly on edit", async () => {
        _clearTreeLru();
        const files = {
            "src/a.ts": "export const A = 1;\n",
            "src/b.ts": 'import { A } from "./a";\nexport const B = A + 1;\n',
        };
        const root = await makeRepo(files);
        const p1 = Project.open(root);
        p1.read(["src/a.ts", "src/b.ts"]);
        const tree1 = p1.tree("src/b.ts");
        assert.ok(tree1);
        const stats1 = _treeLruStats();
        assert.ok(stats1.size >= 1 && stats1.size <= stats1.max);

        // Fresh Project.open (simulating Stop recheck) gets the exact cached AST root for unchanged (path, hash).
        const p2 = Project.open(root);
        p2.read(["src/a.ts", "src/b.ts"]);
        const tree2 = p2.tree("src/b.ts");
        assert.strictEqual(tree2, tree1, "Stop recheck must reuse cached AST for unchanged file");

        // Same-path edit with different content produces a fresh AST root (invalidated by content hash).
        const updated = 'import { A } from "./a";\nexport const B = A + 99;\n';
        const p3 = p2.with("src/b.ts", updated);
        const tree3 = p3.tree("src/b.ts");
        assert.notStrictEqual(tree3, tree1, "edited same-path content must not return stale cached tree");
        assert.ok(tree3.text.includes("99"));
    });
});

describe("Wave 7 Track 3: High-precision drift classes D1..D9", () => {
    test("D1 (TS): discriminated / mutually-exclusive union narrowing & union spread breaks with 0-FA controls", async () => {
        const files = {
            "src/base.ts": [
                "type GetPath = (req: string) => string;",
                "export type Opts = {",
                "  router?: string;",
                "  strict?: boolean;",
                "  getPath?: GetPath;",
                "};",
                "export class App {",
                "  constructor(options: Opts = {}) {}",
                "}",
                "",
            ].join("\n"),
            "src/factory.ts": [
                'import { App, type Opts } from "./base";',
                "export class Factory {",
                "  #defaults?: Opts;",
                "  create(options?: Opts) {",
                "    return new App(options && this.#defaults ? { ...this.#defaults, ...options } : (options ?? this.#defaults));",
                "  }",
                "}",
                "",
            ].join("\n"),
            "src/use.ts": [
                'import { App } from "./base";',
                "const fn = (r: string) => r;",
                "export const bad = new App({ strict: false, getPath: fn });",
                "export const ok1 = new App({ strict: false });",
                "export const ok2 = new App({ strict: true, getPath: fn });",
                "",
            ].join("\n"),
        };
        const afterText = [
            "type GetPath = (req: string) => string;",
            "export type Opts = {",
            "  router?: string;",
            "} & (",
            "  | { strict?: true; getPath?: GetPath }",
            "  | { strict: false; getPath?: never }",
            ");",
            "export class App {",
            "  constructor(options: Opts = {}) {}",
            "}",
            "",
        ].join("\n");
        const broken = await breaksIn(files, "src/base.ts", afterText);
        assert.ok(
            broken.some((b) => b.includes("src/factory.ts:L5")),
            `expected spread break: ${JSON.stringify(broken)}`,
        );
        assert.ok(
            broken.some((b) => b.includes("src/use.ts:L3")),
            `expected mutually-exclusive break: ${JSON.stringify(broken)}`,
        );
        assert.ok(
            !broken.some((b) => /src\/use\.ts:L[45]/.test(b)),
            `unexpected FA on valid options: ${JSON.stringify(broken)}`,
        );
    });

    test("D2 (TS): exported `as const` literal string array widening breaks closed `this[k]` indexing", async () => {
        const files = {
            "src/router.ts": "export const METHODS = ['get', 'post'] as const;\n",
            "src/app.ts": [
                'import { METHODS } from "./router";',
                "export class App {",
                "  get!: () => void;",
                "  post!: () => void;",
                "  constructor() {",
                "    const all = [...METHODS];",
                "    all.forEach((m) => { this[m] = () => {}; });",
                "  }",
                "}",
                "",
            ].join("\n"),
            "src/open.ts": [
                'import { METHODS } from "./router";',
                "export class OpenMap {",
                "  [k: string]: () => void;",
                "  constructor() {",
                "    METHODS.forEach((m) => { this[m] = () => {}; });",
                "  }",
                "}",
                "",
            ].join("\n"),
        };
        const broken = await breaksIn(
            files,
            "src/router.ts",
            "export const METHODS = ['get', 'post', 'query'] as const;\n",
        );
        assert.ok(
            broken.some((b) => b.includes("src/app.ts:L7")),
            `expected closed this[m] break: ${JSON.stringify(broken)}`,
        );
        assert.ok(
            !broken.some((b) => b.includes("src/open.ts")),
            `unexpected FA on index-signature class: ${JSON.stringify(broken)}`,
        );
    });

    test("D3 (TS & Py): callable type-alias & call-signature return widening breaks incompatible callers with 0-FA controls", async () => {
        const tsFiles = {
            "src/jsx.ts": [
                "export type Child = string | Promise<string> | number | null | Child[];",
                "export type FC<P = {}> = {",
                "  (props: P): string | Promise<string> | null;",
                "};",
                "",
            ].join("\n"),
            "src/render.ts": [
                'import type { Child, FC } from "./jsx";',
                "export const invoke = (fn: FC<any>, props: any): Child[] => {",
                "  return [fn.call(null, props)];",
                "};",
                "",
            ].join("\n"),
            "src/safe_helper.ts": [
                'import type { FC } from "./jsx";',
                "export interface Ctx<T> extends FC<any> { vals: T[]; }",
                "const getVals = <T>(m: WeakMap<Ctx<unknown>, unknown[]>, c: Ctx<T>): T[] => {",
                "  return (m.get(c as Ctx<unknown>) as T[]) ?? c.vals;",
                "};",
                "export const read = (m: WeakMap<Ctx<unknown>, unknown[]>, c: Ctx<number>): number[] => getVals(m, c);",
                "",
            ].join("\n"),
        };
        const tsAfter = [
            "export type Child = string | Promise<string> | number | null | Child[];",
            "type FCResult = string | Child[] | Promise<string | Child[]> | null;",
            "export type FC<P = {}> = {",
            "  (props: P): FCResult;",
            "};",
            "",
        ].join("\n");
        const tsBroken = await breaksIn(tsFiles, "src/jsx.ts", tsAfter);
        assert.ok(
            tsBroken.some((b) => b.includes("src/render.ts:L3")),
            `expected TS FC return break: ${JSON.stringify(tsBroken)}`,
        );
        assert.ok(
            !tsBroken.some((b) => b.includes("src/safe_helper.ts")),
            `unexpected FA on arrow fn containing inner cast: ${JSON.stringify(tsBroken)}`,
        );

        const pyFiles = {
            "pkg/typing.py": "import typing as t\nProcessor = t.Callable[[], t.Dict[str, t.Any]]\n",
            "pkg/base.py": [
                "import typing as t",
                "from . import typing as ft",
                "class Base:",
                "    def __init__(self) -> None:",
                "        self.processors: t.List[ft.Processor] = []",
                "",
            ].join("\n"),
            "pkg/app.py": [
                "from .base import Base",
                "class App(Base):",
                "    def run(self, ctx: dict) -> None:",
                "        for fn in self.processors:",
                "            ctx.update(fn())",
                "",
            ].join("\n"),
            "pkg/safe_app.py": [
                "import inspect",
                "from .base import Base",
                "class SafeApp(Base):",
                "    async def run(self, ctx: dict) -> None:",
                "        for fn in self.processors:",
                "            res = fn()",
                "            if inspect.isawaitable(res):",
                "                res = await res",
                "            ctx.update(res)",
                "",
            ].join("\n"),
        };
        const pyAfter = [
            "import typing as t",
            "Processor = t.Union[",
            "    t.Callable[[], t.Dict[str, t.Any]],",
            "    t.Callable[[], t.Awaitable[t.Dict[str, t.Any]]],",
            "]",
            "",
        ].join("\n");
        const pyBroken = await breaksIn(pyFiles, "pkg/typing.py", pyAfter);
        assert.ok(
            pyBroken.some((b) => b.includes("pkg/app.py:L5")),
            `expected Py callable alias break: ${JSON.stringify(pyBroken)}`,
        );
        assert.ok(
            !pyBroken.some((b) => b.includes("pkg/safe_app.py")),
            `unexpected FA on isawaitable-guarded caller: ${JSON.stringify(pyBroken)}`,
        );
    });

    test("D4 (Py): decorator-factory callability break + @t.overload fixed-arity Callable return", async () => {
        const files = {
            "pkg/helpers.py": [
                "import typing as t",
                "def wrap_ctx(f: t.Iterator[str] | t.Callable[..., t.Iterator[str]]) -> t.Iterator[str]:",
                "    return iter([])",
                "",
            ].join("\n"),
            "pkg/use.py": [
                "from . import helpers",
                "def run():",
                "    @helpers.wrap_ctx",
                "    def gen():",
                '        yield "ok"',
                "    return list(gen())",
                "",
            ].join("\n"),
        };
        const afterText = [
            "import typing as t",
            "@t.overload",
            "def wrap_ctx(f: t.Iterator[str]) -> t.Iterator[str]: ...",
            "@t.overload",
            "def wrap_ctx(f: t.Callable[..., t.Iterator[str]]) -> t.Callable[[t.Iterator[str]], t.Iterator[str]]: ...",
            "def wrap_ctx(f: t.Iterator[str] | t.Callable[..., t.Iterator[str]]) -> t.Iterator[str] | t.Callable[[t.Iterator[str]], t.Iterator[str]]:",
            "    return iter([])",
            "",
        ].join("\n");
        const broken = await breaksIn(files, "pkg/helpers.py", afterText);
        assert.ok(
            broken.some((b) => b.includes("pkg/use.py:L6")),
            `expected @t.overload decorator arity break: ${JSON.stringify(broken)}`,
        );
    });

    test("D5 (Py): unhandled removed re-export behind closed __getattr__ & unannotated non-callable __getattr__ return", async () => {
        const files = {
            "pkg/sub.py": "def helper(): return 1\ndef legacy(): return 2\n",
            "pkg/__init__.py": [
                "from .sub import helper",
                "from .sub import legacy",
                "",
                "def __getattr__(name):",
                '    if name == "old":',
                "        return helper",
                "    raise AttributeError(name)",
                "",
            ].join("\n"),
            "pkg/caller_a.py": "import pkg\nx = pkg.legacy()\n",
            "pkg/caller_b.py": "from pkg import DynamicCls\ninst = DynamicCls()\n",
        };
        // Case 1: removed `legacy`, typo'd `name == "helper"` twice in __getattr__ -> `legacy` unhandled!
        const afterTypo = [
            "def __getattr__(name):",
            '    if name == "old":',
            "        return 1",
            '    if name == "helper":',
            "        from .sub import helper",
            "        return helper",
            '    if name == "helper":',
            "        from .sub import legacy",
            "        return legacy",
            "    raise AttributeError(name)",
            "",
        ].join("\n");
        const brokenTypo = await breaksIn(files, "pkg/__init__.py", afterTypo);
        assert.ok(
            brokenTypo.some((b) => b.includes("pkg/caller_a.py:L2")),
            `expected unhandled re-export break: ${JSON.stringify(brokenTypo)}`,
        );

        // Case 2: unannotated __getattr__ newly returns `True` -> poisons dynamic callable import `DynamicCls()`!
        const afterLit = [
            "from .sub import helper",
            "from .sub import legacy",
            "",
            "def __getattr__(name):",
            '    if name == "old":',
            "        return helper",
            '    if name == "flag":',
            "        return True",
            "    raise AttributeError(name)",
            "",
        ].join("\n");
        const brokenLit = await breaksIn(files, "pkg/__init__.py", afterLit);
        assert.ok(
            brokenLit.some((b) => b.includes("pkg/caller_b.py:L2")),
            `expected unannotated __getattr__ literal break: ${JSON.stringify(brokenLit)}`,
        );
        assert.ok(
            !brokenLit.some((b) => b.includes("pkg/caller_a.py")),
            `explicit export must not be flagged: ${JSON.stringify(brokenLit)}`,
        );

        // Case 3: newly adding unannotated `__getattr__` returning a non-callable literal to a module with no prior
        // `__getattr__` must NOT early-exit as a pure top-level addition.
        const noGaFiles = {
            "pkg/sub.py": "def helper(): return 1\n",
            "pkg/__init__.py": "from .sub import helper\n",
            "pkg/caller_b.py": "from pkg import DynamicCls\ninst = DynamicCls()\n",
        };
        const addedGa = [
            "from .sub import helper",
            "",
            "def __getattr__(name):",
            '    if name == "flag":',
            "        return True",
            "    raise AttributeError(name)",
            "",
        ].join("\n");
        const brokenAddedGa = await breaksIn(noGaFiles, "pkg/__init__.py", addedGa);
        assert.ok(
            brokenAddedGa.some((b) => b.includes("pkg/caller_b.py:L2")),
            `expected newly added unannotated __getattr__ to flag callable dynamic import: ${JSON.stringify(brokenAddedGa)}`,
        );
    });

    test("D6 (Rust): exported `pub const` slice-of-tuple type-shape change propagates into `for &(a, b)` destructuring", async () => {
        const files = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": "pub mod defs;\npub mod use_defs;\n",
            "src/defs.rs": 'pub const DEFAULTS: &[(&str, &[&str])] = &[("rs", &["*.rs"])];\n',
            "src/use_defs.rs": [
                "use crate::defs::DEFAULTS;",
                "pub struct Reg;",
                "impl Reg {",
                "    pub fn add(&mut self, name: &str, ext: &str) {}",
                "    pub fn load(&mut self) {",
                "        for &(name, exts) in DEFAULTS {",
                "            for ext in exts { self.add(name, ext); }",
                "        }",
                "    }",
                "}",
                "",
            ].join("\n"),
        };
        const broken = await breaksIn(
            files,
            "src/defs.rs",
            'pub const DEFAULTS: &[(&[&str], &[&str])] = &[(&["rs"], &["*.rs"])];\n',
        );
        assert.ok(
            broken.some((b) => b.includes("src/use_defs.rs:L7")),
            `expected destructuring slot break: ${JSON.stringify(broken)}`,
        );
    });

    test("D7 (Rust): #[derive] trait removal & undeclared derive crate flag container structs and trait-bounded calls", async () => {
        const files = {
            "Cargo.toml":
                '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nserde = { version = "1", features = ["derive"] }\n',
            "src/lib.rs": "pub mod stats;\npub mod msg;\npub mod use_stats;\n",
            "src/stats.rs": [
                "use serde::Serialize;",
                "#[derive(Clone, Debug, Serialize)]",
                "pub struct Stats { pub count: u64 }",
                "",
            ].join("\n"),
            "src/msg.rs": [
                "use serde::Serialize;",
                "use crate::stats::Stats;",
                "#[derive(Serialize)]",
                "pub struct End { pub stats: Stats }",
                "",
            ].join("\n"),
            "src/use_stats.rs": ["use crate::stats::Stats;", "pub fn dup(s: &Stats) -> Stats { s.clone() }", ""].join(
                "\n",
            ),
        };
        // Case 1: removing Clone breaks `.clone()` in use_stats.rs
        const noClone = await breaksIn(files, "src/stats.rs", files["src/stats.rs"].replace("Clone, ", ""));
        assert.ok(
            noClone.some((b) => b.includes("src/use_stats.rs:L2")),
            `expected Clone removal break: ${JSON.stringify(noClone)}`,
        );
        assert.ok(
            !noClone.some((b) => b.includes("src/msg.rs")),
            `msg.rs does not derive Clone: ${JSON.stringify(noClone)}`,
        );

        // Case 2: switching `use serde::Serialize` -> `use serde_derive::Serialize` (absent from Cargo.toml) breaks container struct `End` and `serde_json::to_writer_pretty`
        const filesWithSerCall = {
            ...files,
            "src/writer.rs": [
                "use crate::stats::Stats;",
                "pub fn write_stats(s: &Stats) { let _ = serde_json::to_writer_pretty(std::io::sink(), s); }",
                "",
            ].join("\n"),
            "src/lib.rs": "pub mod stats;\npub mod msg;\npub mod use_stats;\npub mod writer;\n",
        };
        const badCrate = await breaksIn(
            filesWithSerCall,
            "src/stats.rs",
            filesWithSerCall["src/stats.rs"].replace("use serde::Serialize;", "use serde_derive::Serialize;"),
        );
        assert.ok(
            badCrate.some((b) => b.includes("src/msg.rs:L4")),
            `expected undeclared derive crate break: ${JSON.stringify(badCrate)}`,
        );
        assert.ok(
            badCrate.some((b) => b.includes("src/writer.rs:L2")),
            `expected scoped serde_json::to_writer_pretty break: ${JSON.stringify(badCrate)}`,
        );

        // Case 3 (0-FA): dotted-key Cargo.toml dependencies (`serde.workspace = true`, `serde.features = [...]`) must be recognized as declared!
        const dottedCargoFiles = {
            "Cargo.toml":
                '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nserde.workspace = true\nserde.features = ["derive"]\nserde_derive = "1"\n',
            "src/lib.rs": "pub mod item;\npub mod wrap;\n",
            "src/item.rs": [
                "use serde_derive::Serialize;",
                "#[derive(Serialize)]",
                "pub struct Item { pub id: u64 }",
                "",
            ].join("\n"),
            "src/wrap.rs": [
                "use serde::Serialize;",
                "use crate::item::Item;",
                "#[derive(Serialize)]",
                "pub struct Wrap { pub item: Item }",
                "",
            ].join("\n"),
        };
        const dottedOk = await breaksIn(
            dottedCargoFiles,
            "src/item.rs",
            ["#[derive(serde::Serialize)]", "pub struct Item { pub id: u64 }", ""].join("\n"),
        );
        assert.deepEqual(
            dottedOk,
            [],
            `serde.workspace = true must not trigger undeclared-crate FA: ${JSON.stringify(dottedOk)}`,
        );
    });

    test("D8 (Rust/Go/Py): Rust Result alias change, Go pointer-vs-value receiver break, Py @property flip & __all__ removal", async () => {
        // D8a: Rust Result<T> -> anyhow::Result<T>
        const rsFiles = {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/lib.rs": [
                "pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;",
                "pub mod args;",
                "pub mod runner;",
                "",
            ].join("\n"),
            "src/args.rs": "use crate::Result;\npub fn parse() -> Result<u32> { Ok(1) }\n",
            "src/runner.rs":
                "use crate::Result;\nuse crate::args;\npub fn run() -> Result<u32> { let x = args::parse()?; Ok(x) }\n",
        };
        const rsBroken = await breaksIn(rsFiles, "src/args.rs", "pub fn parse() -> anyhow::Result<u32> { Ok(1) }\n");
        assert.ok(
            rsBroken.some((b) => b.includes("src/runner.rs:L3")),
            `expected Rust Result alias break: ${JSON.stringify(rsBroken)}`,
        );

        // D8b: Go value -> pointer receiver breaks value passed to interface & unaddressable `S{}.M()`, NOT addressable `var s S; s.M()`
        const goFiles = {
            "go.mod": "module example.com/demo\n\ngo 1.22\n",
            "svc.go": [
                "package demo",
                "type Runner interface { Run() }",
                "type Job struct{}",
                "func (j Job) Run() {}",
                "",
            ].join("\n"),
            "use.go": [
                "package demo",
                "func bad1() { var _ Runner = Job{} }",
                "func bad2() { Job{}.Run() }",
                "func ok1() { var _ Runner = &Job{} }",
                "func ok2() { var j Job; j.Run() }",
                "",
            ].join("\n"),
        };
        const goBroken = await breaksIn(
            goFiles,
            "svc.go",
            goFiles["svc.go"].replace("func (j Job) Run()", "func (j *Job) Run()"),
        );
        assert.ok(
            goBroken.some((b) => b.includes("use.go:L2")),
            `expected Go interface value break: ${JSON.stringify(goBroken)}`,
        );
        assert.ok(
            goBroken.some((b) => b.includes("use.go:L3")),
            `expected Go unaddressable call break: ${JSON.stringify(goBroken)}`,
        );
        assert.ok(
            !goBroken.some((b) => /use\.go:L[45]/.test(b)),
            `unexpected FA on &Job{} / addressable var: ${JSON.stringify(goBroken)}`,
        );

        // D8c: Python @property <-> method flip & __all__ removal
        const pyFiles = {
            "pkg/model.py": [
                '__all__ = ["User", "helper"]',
                "class User:",
                "    def label(self) -> str:",
                '        return "u"',
                "def helper() -> int:",
                "    return 1",
                "",
            ].join("\n"),
            "pkg/use_prop.py": "from .model import User\ndef f(u: User) -> str:\n    return u.label()\n",
            "pkg/use_star.py": "from .model import *\nx = helper()\n",
        };
        const propBroken = await breaksIn(
            pyFiles,
            "pkg/model.py",
            pyFiles["pkg/model.py"].replace(
                "    def label(self) -> str:",
                "    @property\n    def label(self) -> str:",
            ),
        );
        assert.ok(
            propBroken.some((b) => b.includes("pkg/use_prop.py:L3")),
            `expected @property flip break: ${JSON.stringify(propBroken)}`,
        );

        const allBroken = await breaksIn(
            pyFiles,
            "pkg/model.py",
            pyFiles["pkg/model.py"].replace('__all__ = ["User", "helper"]', '__all__ = ["User"]'),
        );
        assert.ok(
            allBroken.some((b) => b.includes("pkg/use_star.py:L2")),
            `expected __all__ star-import break: ${JSON.stringify(allBroken)}`,
        );
    });

    test("D9 (TS): cross-file generic type-argument arity mismatch poisons callers of exported symbol", async () => {
        const files = {
            "src/types.ts": "export interface Client<T> { req: T; }\n",
            "src/client.ts": [
                'import type { Client } from "./types";',
                "export function makeClient<T>(url: string): Client<T> { return {} as Client<T>; }",
                "",
            ].join("\n"),
            "src/app.ts": [
                'import { makeClient } from "./client";',
                'export const c = makeClient<string>("/");',
                "",
            ].join("\n"),
        };
        const broken = await breaksIn(
            files,
            "src/client.ts",
            [
                'import type { Client } from "./types";',
                "export function makeClient<T, P extends string = string>(url: P): Client<T, P> { return {} as Client<T, P>; }",
                "",
            ].join("\n"),
        );
        assert.ok(
            broken.some((b) => b.includes("src/app.ts:L2")),
            `expected D9 cross-file generic arity break: ${JSON.stringify(broken)}`,
        );

        // Negative: valid arity (1 arg for Client<T>) produces 0 breaks.
        const safe = await breaksIn(
            files,
            "src/client.ts",
            [
                'import type { Client } from "./types";',
                "export function makeClient<T>(url: string): Client<T> { void url; return {} as Client<T>; }",
                "",
            ].join("\n"),
        );
        assert.deepEqual(safe, []);

        // Member-level mismatch (Router.get) must poison Router.get callers without poisoning sibling Router.fetch.
        const memberFiles = {
            "src/types.ts": "export interface Handler<A = unknown> { a: A; }\n",
            "src/router.ts": [
                'import type { Handler } from "./types";',
                "export class Router {",
                "  get!: Handler<string>;",
                "  fetch(req: string): string { return req; }",
                "}",
                "",
            ].join("\n"),
            "src/use_get.ts":
                'import { Router } from "./router";\nexport const r = new Router();\nexport const g = r.get;\n',
            "src/use_fetch.ts": 'import { Router } from "./router";\nexport const f = (r: Router) => r.fetch("/");\n',
        };
        const memberBroken = await breaksIn(
            memberFiles,
            "src/router.ts",
            [
                'import type { Handler } from "./types";',
                "export class Router {",
                "  get!: Handler<string, number>;",
                "  fetch(req: string): string { return req; }",
                "}",
                "",
            ].join("\n"),
        );
        assert.ok(
            memberBroken.some((b) => b.includes("src/use_get.ts:L3")),
            `expected member-level D9 hit on Router.get: ${JSON.stringify(memberBroken)}`,
        );
        assert.ok(
            !memberBroken.some((b) => b.includes("src/use_fetch.ts")),
            `unexpected D9 bleed onto sibling Router.fetch: ${JSON.stringify(memberBroken)}`,
        );
    });

    test("breaksOf prioritizes core production files and tests ahead of examples/benchmarks", async () => {
        const files = {
            "src/api.ts": "export function greet(name: string): string { return name; }\n",
            "examples/demo.ts": 'import { greet } from "../src/api";\nexport const x = greet("a");\n',
            "benchmarks/bench.ts": 'import { greet } from "../src/api";\nexport const y = greet("b");\n',
            "src/app.ts": 'import { greet } from "./api";\nexport const z = greet("c");\n',
            "tests/app.test.ts": 'import { greet } from "../src/api";\nexport const t = greet("d");\n',
        };
        const root = await makeRepo(files);
        const afterText = "export function greet(name: string, title: string): string { return title + name; }\n";
        writeFileSync(join(root, "src/api.ts"), afterText);
        const breaks = findBreaks(root, "src/api.ts", files["src/api.ts"], afterText);
        assert.equal(breaks.length, 1);
        assert.deepEqual(
            breaks[0].callers.map((c) => c.file),
            ["src/app.ts", "tests/app.test.ts", "benchmarks/bench.ts", "examples/demo.ts"],
        );
    });
});
