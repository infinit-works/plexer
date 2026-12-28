import test from "node:test";
import assert from "node:assert/strict";
import { codeReady, scoreAnswer, shownAt, sourcePrinted } from "../../bench/retrieval.js";
import { asQuestion, namesTheCode } from "../../bench/truth/retrieval.js";

const target = { file: "src/cors.ts", name: "cors", start: 60, end: 90 };
const twin = { ...target, name: "handle", twins: true };
const shown = (output, one = target) => shownAt(output, [one])[0] < Infinity;

test("every tool's way of naming a function counts", () => {
    for (const output of [
        "1. cors · function — src/cors.ts:L60-L90",
        "src/cors.ts:60-90 cors export const cors = () => {",
        "**`src/cors.ts`** — Context(references)\n\n60\texport const cors = (options) => {",
        "  app.src.cors.cors Function src/cors.ts 60-90 -23.97",
        "function    cors\n  src/cors.ts:60",
    ])
        assert.ok(shown(output), output);
});

test("the name must belong to the right file", () => {
    assert.ok(!shown("src/other.ts\n cors()"));
    assert.ok(!shown("src/cors.ts\n nothing here\nsrc/other.ts\n cors()"));
    assert.ok(!shown("packages/app/src/cors.ts cors"));
    assert.ok(!shown("src/cors.ts:L1-L200 whole file"));
});

test("counts, and lines of other files, are not line numbers", () => {
    for (const output of [
        "`BaseMime` (src/cors.ts:35) — 70 callers in `src/x.ts`",
        "70 callers in src/cors.ts",
        "tree src/cors.ts:L7-L16 ← called at src/mux.ts:70",
    ])
        assert.ok(!shown(output, twin), output);
    assert.ok(shown("called at src/cors.ts:70", twin));
});

test("file names inside printed code do not end a file's section", () => {
    const output = "src/cors.ts\n 61 import './x.js'\n 62 cors";
    assert.equal(shownAt(output, [target])[0], Infinity);
    assert.ok(shownAt(output, [target], new Set(["src/cors.ts"]))[0] < Infinity);
});

test("in printed code with line numbers, a call or comment does not show the function", () => {
    assert.ok(!shown("src/cors.ts\n12: app.use(cors())"));
    assert.ok(!shown("**`src/cors.ts`**\n\n120\t// like cors"));
    assert.ok(shown("src/cors.ts\n60: export const cors = () => {"));
});

test("a name shared inside the file needs its line", () => {
    assert.ok(!shown("src/cors.ts\n handle()", twin));
    assert.ok(shown("src/cors.ts:L60-L90 handle", twin));
    assert.ok(shown("src/cors.ts\n60: handle() {", twin));
});

test("scores count what fits in each size", () => {
    const late = `src/cors.ts\n${"x".repeat(3000)}\ncors`;
    assert.deepEqual(scoreAnswer(late, [target]).shown, [0, 1, 1]);
    assert.deepEqual(scoreAnswer("", [target]).shown, [0, 0, 0]);
});

test("questions lose commit prefixes, issue numbers and trailers", () => {
    assert.equal(
        asQuestion(
            "fix(etag)!: keep commas in quoted tags (#5353)\n\nThe parser split them.\n\nCo-Authored-By: A <a@b.c>",
        ),
        "keep commas in quoted tags. The parser split them.",
    );
    assert.ok(namesTheCode("make cors faster", [target]));
    assert.ok(!namesTheCode("make requests faster", [target]));
});

test("source counts only when its lines are printed below the right file", () => {
    const wanted = [
        {
            ...target,
            source: ["export function cors(options) {", "  const headers = new Headers();", "  return headers;", "}"],
        },
    ];
    const printed = (output) => sourcePrinted(output, wanted);
    assert.equal(
        printed(
            "src/cors.ts:10-13 cors\n10: export function cors(options) {\n11:   const headers = new Headers();\n12:   return headers;\n13: }",
        ),
        1,
    );
    assert.equal(
        printed("src/cors.ts\n```\n10\texport function cors(options) {\n11\t  const headers = new Headers();\n```"),
        2 / 3,
    );
    assert.equal(printed("src/cors.ts:10-13 cors export function cors(options) {"), 0);
    assert.equal(printed("src/other.ts\n10: export function cors(options) {"), 0);
    assert.equal(sourcePrinted(`src/cors.ts\n${"x".repeat(9000)}\n12:   return headers;`, wanted), 0);
});

test("codeReady requires at least 50% of telling source lines within each byte cutoff", () => {
    const wanted = [
        {
            file: "src/cors.ts",
            name: "cors",
            start: 10,
            end: 13,
            source: ["export function cors(options) {", "  const headers = new Headers();", "  return headers;", "}"],
        },
        {
            file: "src/etag.ts",
            name: "etag",
            start: 20,
            end: 23,
            source: ["export function etag(body) {", "  const digest = hash(body);", "  return digest;", "}"],
        },
    ];
    // Bare location list has shown=1 but codeReady=0.
    const bare = "src/cors.ts:10-13 cors\nsrc/etag.ts:20-23 etag\n";
    assert.deepEqual(scoreAnswer(bare, wanted).shown, [1, 1, 1]);
    assert.deepEqual(scoreAnswer(bare, wanted).codeReady, [0, 0, 0]);

    // 1 of 3 telling lines (< 50%) is not code-ready; 2 of 3 telling lines (>= 50%) is code-ready.
    const partial = "src/cors.ts\n10: export function cors(options) {\n";
    assert.equal(codeReady(partial, [wanted[0]]), 0);
    const halfPlus = "src/cors.ts\n10: export function cors(options) {\n11:   const headers = new Headers();\n";
    assert.equal(codeReady(halfPlus, [wanted[0]]), 1);

    // First target printed inside 2 KB, second target printed after 4 KB (inside 8 KB).
    const staggered = `${halfPlus}${"// pad\n".repeat(600)}src/etag.ts\n20: export function etag(body) {\n21:   const digest = hash(body);\n`;
    assert.deepEqual(scoreAnswer(staggered, wanted).codeReady, [0.5, 0.5, 1]);
});
