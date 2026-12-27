import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { claimsOf, codeOnly, prepare, score } from "../../bench/graph.js";
import { freeze, pack, unpack } from "../../bench/truth/scip.js";

const root = mkdtempSync(join(tmpdir(), "plexer-graph-suite-"));
after(() => rmSync(root, { recursive: true, force: true }));
const write = (name, lines) => writeFileSync(join(root, name), lines.join("\n"));
write("a.ts", [
    "export function used() {}",
    "export function other() { used() }",
    "export interface Shape { area(): number }",
    "export class Box implements Shape { area() { return 1 } }",
]);
write("b.ts", [
    "import { used } from './a'",
    "export function caller(shape) {",
    "  used()",
    "  shape.area()",
    "  thing.other()",
    "}",
    "// other",
    "const text = 'used'",
]);

const definitions = new Map([
    ["used", { file: 0, name: "used", kind: "function", lines: [1] }],
    ["other", { file: 0, name: "other", kind: "function", lines: [2] }],
    ["Shape#area", { file: 0, name: "area", kind: "function", lines: [3] }],
    ["Box#area", { file: 0, name: "area", kind: "function", lines: [4] }],
]);
const uses = [
    { symbol: "used", name: "used", file: 0, line: 2, use: 1 },
    { symbol: "used", name: "used", file: 1, line: 1, use: 2 },
    { symbol: "used", name: "used", file: 1, line: 3, use: 1 },
    { symbol: "Shape#area", name: "area", file: 1, line: 4, use: 1 },
];
const scopes = {
    "a.ts": {
        functions: [
            [1, 1, 1],
            [2, 2, 2],
        ],
        imports: [],
    },
    "b.ts": { functions: [[2, 6, 2]], imports: [[1, 1]] },
};
const frozen = freeze({
    files: ["a.ts", "b.ts"],
    definitions,
    uses,
    bases: new Map([["Box#area", ["Shape#area"]]]),
    scopes,
});
const answers = prepare(
    {
        ...frozen,
        refs: unpack(frozen.refs, 4),
        via: unpack(frozen.via, 3),
        elsewhere: unpack(frozen.elsewhere, 3),
        functions: [scopes["a.ts"].functions, scopes["b.ts"].functions],
    },
    root,
    "typescript",
);

const link = (name, line, sites, file = "b.ts") => ({
    name,
    file: "a.ts",
    start: line,
    end: line,
    by: { file, start: 2, end: 6 },
    sites,
    tier: "t",
});
const right = [link("used", 1, [3]), link("used", 1, [2], "a.ts"), link("area", 3, [4])];
const result = (links) => score(answers, claimsOf(answers, links));

test("rows survive packing", () => {
    const rows = [
        [2, 1, 5],
        [0, 3, 1],
        [2, 1, 5],
        [2, 0, 9],
    ];
    assert.deepEqual(unpack(pack(rows), 3), [
        [0, 3, 1],
        [2, 0, 9],
        [2, 1, 5],
    ]);
});

test("a tool that knows every answer scores 100% and an empty one scores 0", () => {
    for (const level of ["file", "function"]) {
        assert.equal(result(right)[level].f1, 1);
        assert.equal(result([])[level].recall, 0);
    }
});

test("a link to code that does not use the definition is wrong", () => {
    const wrong = result([...right, link("used", 1, [1]), link("other", 2, [3])]);
    assert.equal(wrong.file.recall, 1);
    assert.equal(wrong.function.unchecked + wrong.function.wrong, 1);
});

test("an implementation reached through its interface is neither right nor wrong", () => {
    const extra = result([...right, link("area", 4, [4])]);
    assert.equal(extra.file.precision, 1);
    assert.equal(extra.file.unchecked, 0);
});

test("a name the compiler could not resolve is reported as unchecked", () => {
    const extra = result([...right, link("other", 2, [5])]);
    assert.equal(extra.file.wrong, 0);
    assert.equal(extra.file.unchecked, 1);
});

test("an import alone is not a use", () => {
    const only = prepare(
        { ...frozen, refs: [[0, 1, 1, 2]], via: [], elsewhere: [], functions: [[], []] },
        root,
        "typescript",
    );
    const none = score(only, claimsOf(only, [link("used", 1, [1])]));
    assert.deepEqual([none.file.all, none.file.wrong, none.file.unchecked], [0, 0, 0]);
});

test("a tool without line numbers is scored through its own source node", () => {
    assert.equal(result([link("used", 1, []), link("area", 3, [])]).file.f1, 1);
});

test("comments and strings are not code", () => {
    assert.equal(codeOnly("a // b\n'c' d", "typescript").replace(/\s+/g, " ").trim(), "a d");
    assert.equal(codeOnly("x = '''y\nz''' # w", "python").trim(), "x =");
    assert.equal(codeOnly("a --[[ b\nc ]] d -- e", "luau").replace(/\s+/g, " ").trim(), "a d");
    assert.equal(codeOnly('let c = \'"\'; b("x") // y', "rust").replace(/\s+/g, " ").trim(), "let c = ; b( )");
});

test("a use by a whole file is not credited to its first function", () => {
    const { function: byFunction, file } = result([
        { name: "used", file: "a.ts", start: 1, end: 1, by: { file: "b.ts", start: 1, end: 8 }, sites: [], tier: "t" },
    ]);
    assert.equal(file.hit, 1);
    assert.equal(byFunction.hit + byFunction.wrong + byFunction.unchecked, 0);
});
