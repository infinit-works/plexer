import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { describeBreak, findBreaks } from "../../src/blast/breaks.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

const dirs = [];

async function indexFixture(tag, files) {
    const dir = mkdtempSync(join(tmpdir(), `plx-w12-${tag}-`));
    dirs.push(dir);
    for (const [rel, src] of Object.entries(files)) {
        const full = join(dir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, src, "utf8");
    }
    const res = await buildGraph(dir, { silent: true });
    assert.deepEqual(res.errors, []);
    return dir;
}

afterEach(() => {
    closeSqliteStores();
    while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

describe("Wave 12 Track 12A: sound concrete nominal, TS new_expression, Python assignment, and implicit tail async drift", () => {
    test("Python concrete class parameter retypes catch primitives/dict/None while sparing Protocol, TypedDict, and Optional", async () => {
        await warmGrammars(["a.py"]);
        const before = [
            "import typing as t",
            "class Context:",
            "    def __init__(self, name: str) -> None:",
            "        self.name = name",
            "class Duck(t.Protocol):",
            "    def quack(self) -> None: ...",
            "class Opts(t.TypedDict):",
            "    flag: bool",
            "def apply(ctx: t.Optional[str], info: t.Optional[Context], cfg: dict) -> str:",
            "    return str(ctx)",
        ].join("\n");
        const caller = ["from api import apply", "def run():", '    apply("raw", None, {"flag": True})'].join("\n");
        const root = await indexFixture("py-concrete", { "api.py": before, "caller.py": caller });

        // Breaking: ctx Optional[str] -> Context, info Optional[Context] -> Context, cfg dict -> Context
        const broken = before.replace(
            "def apply(ctx: t.Optional[str], info: t.Optional[Context], cfg: dict) -> str:",
            "def apply(ctx: Context, info: Context, cfg: Context) -> str:",
        );
        const hits = findBreaks(root, "api.py", before, broken).map(describeBreak);
        assert.ok(
            hits.some((h) => h.includes("apply") && h.includes("caller.py:L3")),
            `expected break on caller.py:L3, got: ${JSON.stringify(hits)}`,
        );

        // Harmless: Protocol and TypedDict remain conservative (zero FA)
        const harmlessProto = before.replace(
            "def apply(ctx: t.Optional[str], info: t.Optional[Context], cfg: dict) -> str:",
            "def apply(ctx: Duck, info: t.Optional[Context], cfg: Opts) -> str:",
        );
        const protoHits = findBreaks(root, "api.py", before, harmlessProto).map(describeBreak);
        assert.deepEqual(protoHits, [], `unexpected FA on Protocol/TypedDict: ${JSON.stringify(protoHits)}`);
    });

    test("Python typed assignment and local variable reassignment catch return-type breaks", async () => {
        await warmGrammars(["a.py"]);
        const before = "def fetch() -> str:\n    return 'ok'\n";
        const caller = [
            "from api import fetch",
            "def run() -> None:",
            "    val: str = fetch()",
            "    prev: str = 'init'",
            "    prev = fetch()",
            "    print(val, prev)",
        ].join("\n");
        const root = await indexFixture("py-assign", { "api.py": before, "caller.py": caller });

        const broken = "def fetch() -> int:\n    return 1\n";
        const hits = findBreaks(root, "api.py", before, broken).map(describeBreak);
        assert.ok(
            hits.some((h) => h.includes("caller.py:L3")),
            `expected typed assignment break on L3, got: ${JSON.stringify(hits)}`,
        );
        assert.ok(
            hits.some((h) => h.includes("caller.py:L5")),
            `expected local reassignment break on L5, got: ${JSON.stringify(hits)}`,
        );
    });

    test("TS non-nullable nominal rejects null/undefined, new Foo() catches primitive retypes, and expression-body arrows catch async", async () => {
        await warmGrammars(["a.ts"]);
        const before = [
            "export class Box { value = 1; }",
            "export type MaybeBox = Box | null;",
            "export function takeBox(b: Box | null, x: Box): string { return String(b ?? x); }",
            "export function compute(): string { return 'ok'; }",
        ].join("\n");
        const caller = [
            'import { Box, takeBox, compute } from "./api";',
            "export function passNull() { return takeBox(null, new Box()); }",
            "export function passCtor() { return takeBox(new Box(), new Box()); }",
            "export const syncArrow = (): string => compute();",
            "export const asyncArrow = async (): Promise<string> => compute();",
        ].join("\n");
        const root = await indexFixture("ts-nominal-async", { "api.ts": before, "caller.ts": caller });

        // 1. Dropping `| null` on concrete class `Box` breaks `takeBox(null, ...)`
        const nonNull = before.replace("b: Box | null", "b: Box");
        const nullHits = findBreaks(root, "api.ts", before, nonNull).map(describeBreak);
        assert.ok(
            nullHits.some((h) => h.includes("caller.ts:L2")),
            `expected null-to-Box break on L2, got: ${JSON.stringify(nullHits)}`,
        );
        assert.ok(
            !nullHits.some((h) => h.includes("caller.ts:L3")),
            `unexpected break on new Box() L3: ${JSON.stringify(nullHits)}`,
        );

        // 2. Retyping `x: Box` -> `x: number` breaks `new Box()`
        const numParam = before.replace("x: Box", "x: number");
        const ctorHits = findBreaks(root, "api.ts", before, numParam).map(describeBreak);
        assert.ok(
            ctorHits.some((h) => h.includes("caller.ts:L2") || h.includes("caller.ts:L3")),
            `expected new Box() -> number break, got: ${JSON.stringify(ctorHits)}`,
        );

        // 3. Making `compute` async breaks `syncArrow` (`(): string => compute()`) but NOT `asyncArrow`
        const asyncApi = before.replace(
            "export function compute(): string { return 'ok'; }",
            "export async function compute(): Promise<string> { return 'ok'; }",
        );
        const asyncHits = findBreaks(root, "api.ts", before, asyncApi).map(describeBreak);
        assert.ok(
            asyncHits.some((h) => h.includes("caller.ts:L4")),
            `expected sync arrow break on L4, got: ${JSON.stringify(asyncHits)}`,
        );
        assert.ok(
            !asyncHits.some((h) => h.includes("caller.ts:L5")),
            `unexpected break on async arrow L5: ${JSON.stringify(asyncHits)}`,
        );

        // 4. Harmless: replacing `Box | null` with type alias `MaybeBox` (`Box | null`) produces 0 FA
        const aliasApi = before.replace("b: Box | null", "b: MaybeBox");
        const aliasHits = findBreaks(root, "api.ts", before, aliasApi).map(describeBreak);
        assert.deepEqual(aliasHits, [], `unexpected FA on MaybeBox alias: ${JSON.stringify(aliasHits)}`);
    });

    test("Rust implicit tail return catches make-it-async on sync callers while sparing async callers", async () => {
        await warmGrammars(["a.rs"]);
        const before = "pub fn fetch() -> usize { 42 }\n";
        const caller = [
            "use crate::api::fetch;",
            "pub fn sync_tail() -> usize { fetch() }",
            "pub async fn async_tail() -> usize { fetch().await }",
        ].join("\n");
        const root = await indexFixture("rs-tail-async", {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
            "src/lib.rs": "pub mod api;\npub mod caller;\n",
            "src/api.rs": before,
            "src/caller.rs": caller,
        });

        const asyncApi = "pub async fn fetch() -> usize { 42 }\n";
        const hits = findBreaks(root, "src/api.rs", before, asyncApi).map(describeBreak);
        assert.ok(
            hits.some((h) => h.includes("src/caller.rs:L2")),
            `expected Rust implicit tail async break on L2, got: ${JSON.stringify(hits)}`,
        );
        assert.ok(
            !hits.some((h) => h.includes("src/caller.rs:L3")),
            `unexpected break on awaited L3: ${JSON.stringify(hits)}`,
        );
    });
});
