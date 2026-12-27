import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { syntaxErrors } from "../helpers/syntax.js";
import { buildGraph } from "../../src/graph/build.js";

/** Code that the grammars don't know, with the definitions that must be found in it. */
const CASES = {
    "Writer.cs": [
        `namespace App
{
    public abstract partial class Writer
#if HAVE_ASYNC
        : IAsyncDisposable
#endif
    {
        public int Depth()
        {
            if (_full)
            {
                return 1;
            }
            else
#if DEBUG
            if (_debug)
#endif
            {
                return 2;
            }
        }
        public void Close() { Depth(); }
    }
}
`,
        ["App", "Writer", "Writer.Close", "Writer.Depth"],
        ["Writer.Close > Writer.Depth"],
    ],
    "state.h": [
        `typedef struct State { int size; } State;
typedef __attribute__((aligned(1))) State LooseState;
APP_API State* state_new(int size);
static APP_NOINLINE int state_size(const State* state) { return state->size; }
int state_twice(const State* state) { return 2 * state_size(state); }
`,
        ["LooseState", "State", "state_new", "state_size", "state_twice"],
        ["state_twice > state_size"],
    ],
    "store.hpp": [
        `#define EACH(count) \\
    /* until { */ \\
    for (int i = 0; i < count; i++)
class API Store // of values
{
    Q_OBJECT
public:
    FIELD(first, 0)
    FIELD(second, sizeof(int))
    int run(int from) { return (this->*step)(from); }
    int next(int n);
    int (Store::*step)(int) = nullptr;
};
bool isDigit(int c) {
    while (unsigned(c - '0') < unsigned(10))
    {
        if (!c)
        {
            return true;
        }
        c++;
    }
    return false;
}
int later(Store& store) { return store.run(offsetof(Store, step.size)); }
`,
        ["EACH", "Store", "Store.next", "Store.run", "isDigit", "later"],
        ["later > Store.run"],
    ],
    "Session.swift": [
        `#if canImport(Network)
import Network
#endif

class Session {
    func start() {
        let codes: [String] = if #available(iOS 11.0, macOS 10.13, *) { ["br"] } else { [] }
        resume(codes)
    }
    #if os(macOS)
    func resume(_ codes: [String]) {}
    #endif
}

func check(session: Session) {
    #expect(session.start() == nil)
}
`,
        ["Session", "Session.resume", "Session.start", "check"],
        ["Session.start > Session.resume", "check > Session.start"],
    ],
    "Bytes.kt": [
        `package app

class Bytes
internal constructor(val data: IntArray) {
    fun digit(c: Char): Int = when (c) {
        in 'a'..'f' -> c - 'a' + 10
        in 'A'..'F' -> c - 'A' + 10
        else -> first()
    }
    fun first(): Int = 0
}

actual class Path internal actual constructor(internal actual val bytes: Bytes) {
    fun digits(): Int = bytes.first()
}
`,
        ["Bytes", "Bytes.data", "Bytes.digit", "Bytes.first", "Path", "Path.bytes", "Path.digits"],
        ["Bytes.digit > Bytes.first", "Path.digits > Bytes.first"],
    ],
};

CASES["search.ts"] = [
    `const using = new Set<string>();
export function used(path: string) { return using.has(path); }
export function all(paths: string[]) { return paths.filter((path) => used(path)); }
`,
    ["all", "used"],
    ["all > used"],
];

test("definitions and calls are found in code that a grammar does not know", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "plexer-rewrites-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const [path, [source]] of Object.entries(CASES)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), source);
    }
    const { contextDir } = await buildGraph(root),
        { nodes, edges } = loadGraphCached(contextDir);
    for (const [path, [, names, calls]] of Object.entries(CASES)) {
        const short = (id) => id.replace(`${path}#`, "");
        assert.deepEqual(
            nodes
                .filter((n) => n.path === path && n.kind !== "file")
                .map((n) => short(n.id))
                .sort(),
            names,
            path,
        );
        const found = edges.filter((e) => e.relation === "calls").map((e) => `${short(e.source)} > ${short(e.target)}`);
        for (const call of calls) assert.ok(found.includes(call), `${path}: ${call} is missing from ${found}`);
    }
});

test("code that only the grammar does not know is no syntax error", async () => {
    for (const path of ["search.ts", "Writer.cs"])
        assert.equal((await syntaxErrors(path, CASES[path][0])).errorCount, 0, path);
});

test("swift: a raw string is no error, also in the files after the first", async () => {
    const source = "let list = [1, 2, 3]\n".repeat(50) + 'let text = #"a "quoted" word"#\n';
    for (let i = 0; i < 3; i++) assert.equal((await syntaxErrors("Text.swift", source)).errorCount, 0);
});
