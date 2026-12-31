import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { describeBreak, findBreaks } from "../../src/blast/breaks.js";
import { buildGraph } from "../../src/graph/build.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

const tempDirs = [];

async function makeIndexedRepo(prefix, files) {
    const root = mkdtempSync(join(tmpdir(), `plexer-w10-drift-${prefix}-`));
    tempDirs.push(root);
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
    const built = await buildGraph(root, { silent: true });
    assert.deepEqual(built.errors, []);
    return root;
}

afterEach(() => {
    closeSqliteStores();
    while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe("Wave 10 Track 10B: Python typing/container drift, branch exprs, and unanimous anyOf calledBy", () => {
    test("Python t.Optional/typing.Union/bare containers catch incompatible retypes with 0 FA on Sequence/Iterable/Optional widenings", async () => {
        await warmGrammars(["a.py"]);
        const beforeApi = [
            "import typing as t",
            "def send(payload: t.Optional[str], meta: t.Union[dict, None], tags: list[str]) -> str:",
            "    return str(payload)",
            "def consume(items: str) -> int:",
            "    return len(items)",
        ].join("\n");
        const caller = [
            "from api import send, consume",
            "def run():",
            '    send("hello", {"k": 1}, ["a", "b"])',
            '    send(None, None, [x for x in ["a"]])',
            "    consume(str(123))",
        ].join("\n");
        const root = await makeIndexedRepo("py-typing", {
            "api.py": beforeApi,
            "caller.py": caller,
        });

        // Breaking: payload t.Optional[str] -> dict, meta t.Union[dict, None] -> bytes, tags list[str] -> int
        const brokenApi = [
            "import typing as t",
            "def send(payload: dict, meta: bytes, tags: int) -> str:",
            "    return str(payload)",
            "def consume(items: str) -> int:",
            "    return len(items)",
        ].join("\n");
        const breaks = findBreaks(root, "api.py", beforeApi, brokenApi).map(describeBreak);
        assert.ok(
            breaks.some((b) => b.includes("send") && b.includes("caller.py:L3")),
            `expected break on caller.py:L3, got: ${JSON.stringify(breaks)}`,
        );

        // Soundness guard: widening str -> t.Sequence[str] or t.Iterable[str] or t.Union[str, None] must produce 0 FA!
        const safeWiden = [
            "import typing as t",
            "def send(payload: t.Union[str, None], meta: t.Optional[t.Mapping[str, int]], tags: t.Sequence[str]) -> str:",
            "    return str(payload)",
            "def consume(items: t.Sequence[str]) -> int:",
            "    return len(items)",
        ].join("\n");
        const safeBreaks = findBreaks(root, "api.py", beforeApi, safeWiden).map(describeBreak);
        assert.deepEqual(
            safeBreaks,
            [],
            `expected 0 FA on Python Sequence/Mapping/Union widenings, got: ${JSON.stringify(safeBreaks)}`,
        );
    });

    test("Rust if/else & match branch receivers and unanimous anyOf calledBy catch retyped method arguments", async () => {
        await warmGrammars(["a.rs"]);
        const beforeLib = [
            "pub enum Match { None, Hit(usize) }",
            "impl Match {",
            "    pub fn or(self, other: Self) -> Self {",
            "        match self { Match::None => other, hit => hit }",
            "    }",
            "}",
            "pub mod caller;",
        ].join("\n");
        const callerRs = [
            "use crate::Match;",
            "pub fn pick(flag: bool) -> Match {",
            "    let mut a = Match::None;",
            "    if flag { a = Match::Hit(1); }",
            "    let b = if flag { Match::Hit(2) } else { Match::None };",
            "    a.or(b)",
            "}",
        ].join("\n");
        const root = await makeIndexedRepo("rs-anyof-branch", {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
            "src/lib.rs": beforeLib,
            "src/caller.rs": callerRs,
        });

        const afterLib = beforeLib.replace("other: Self", "other: std::net::Ipv6Addr");
        const breaks = findBreaks(root, "src/lib.rs", beforeLib, afterLib).map(describeBreak);
        assert.ok(
            breaks.some((b) => b.includes("Match.or") && b.includes("src/caller.rs:L6")),
            `expected Match.or retype break at src/caller.rs:L6, got: ${JSON.stringify(breaks)}`,
        );
    });

    test("TS ternary and builtin constructor expressions catch retyped parameter mismatches with 0 FA on union widening", async () => {
        await warmGrammars(["a.ts"]);
        const beforeApi = "export function formatTag(val: string, data: Map<string, number>): string { return val; }\n";
        const callerTs = [
            'import { formatTag } from "./api.js";',
            "export function go(flag: boolean) {",
            '    const s = flag ? "yes" : String(42);',
            "    return formatTag(s, new Map());",
            "}",
        ].join("\n");
        const root = await makeIndexedRepo("ts-ternary-ctor", {
            "src/api.ts": beforeApi,
            "src/caller.ts": callerTs,
        });

        const brokenApi = "export function formatTag(val: number, data: string): string { return String(val); }\n";
        const breaks = findBreaks(root, "src/api.ts", beforeApi, brokenApi).map(describeBreak);
        assert.ok(
            breaks.some((b) => b.includes("formatTag") && b.includes("src/caller.ts:L4")),
            `expected formatTag retype break at src/caller.ts:L4, got: ${JSON.stringify(breaks)}`,
        );

        const safeApi =
            "export function formatTag(val: string | number, data: Map<string, number> | null): string { return String(val); }\n";
        const safeBreaks = findBreaks(root, "src/api.ts", beforeApi, safeApi).map(describeBreak);
        assert.deepEqual(safeBreaks, [], `expected 0 FA on TS union widening, got: ${JSON.stringify(safeBreaks)}`);
    });
});
