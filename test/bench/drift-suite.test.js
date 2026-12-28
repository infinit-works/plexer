import test from "node:test";
import assert from "node:assert/strict";
import {
    asEditCall,
    claimLines,
    filesIn,
    judge,
    sampleOf,
    scoreDrift,
    stepsOf,
    textClaimLines,
    textOf,
    touchedNames,
    vanishedNames,
    WAYS,
} from "../../bench/drift.js";
import { applyLineChange, BREAKING, generateEdits, HARMLESS, lineChange } from "../../bench/truth/edits.js";

const row = (fields) => ({ broken: [], unsure: [], claimed: [], ownErrors: false, ...fields });

test("a perfect tool scores 100%, a silent one 0%, a noisy one gets alarms", () => {
    const edits = [row({ broken: ["b.ts", "c.ts"] }), row({ unsure: ["d.ts"] }), row({})];
    const perfect = scoreDrift(
        edits.map((r) => ({ ...r, claimed: r.broken })),
        "claimed",
    );
    assert.deepEqual([perfect.warnedShare, perfect.precision, perfect.recall, perfect.alarmsPer100], [1, 1, 1, 0]);
    const silent = scoreDrift(edits, "claimed");
    assert.deepEqual([silent.warnedShare, silent.precision, silent.recall, silent.alarmsPer100], [0, null, 0, 0]);
    const noisy = scoreDrift(
        edits.map((r) => ({ ...r, claimed: ["b.ts", "x.ts"] })),
        "claimed",
    );
    assert.deepEqual([noisy.warnedShare, noisy.alarmsPer100], [1, 100]);
    assert.ok(noisy.precision < 0.5);
});

test("files the checker cannot judge count neither way", () => {
    const { wrong, quiet } = scoreDrift(
        [row({ unsure: ["d.ts"], claimed: ["d.ts"] }), row({ ownErrors: true, claimed: ["e.ts"] })],
        "claimed",
    );
    assert.deepEqual([wrong, quiet], [0, 0]);
});

test("only warning lines are claims, and file names match whole", () => {
    const text = "⚠ contract break: f (removed export) -> src/a.ts:L4\n • calls ← g (src/b.ts:L2)";
    const files = new Set(["src/a.ts", "src/b.ts", "a.ts"]);
    assert.deepEqual([...filesIn(claimLines(text), files)], ["src/a.ts"]);
    assert.deepEqual([...filesIn(text, files)], ["src/a.ts", "src/b.ts"]);
});

test("edit calls are small, unique, and rebuild the file", () => {
    const before = "a\nx\nb\nx\nc\n",
        after = "a\nx\nb\ny\nc\n";
    const { old_string, new_string } = asEditCall(before, after);
    assert.equal(
        before.replace(old_string, () => new_string),
        after,
    );
    assert.equal(before.split(old_string).length, 2);
    assert.equal(applyLineChange(before, lineChange(before, after)), after);
});

test("the wider search finds names on lines that changed", () => {
    const others = new Map([
            ["b.ts", new Set(["cost"])],
            ["c.ts", new Set(["price"])],
        ]),
        code = "function cost(a) {}\nfunction price() {}\n";
    assert.deepEqual([...touchedNames(code, code.replace("(a)", "(a, b)"), others, "typescript")], ["b.ts"]);
    assert.deepEqual([...touchedNames(code, `// new\n${code}`, others, "typescript")], []);
});

test("the search baseline finds names that left the file", () => {
    const others = new Map([
        ["b.ts", new Set(["cost"])],
        ["c.ts", new Set(["other"])],
    ]);
    assert.deepEqual(
        [...vanishedNames("function cost() {}\n", "// was cost\nfunction price() {}\ncost()\n", others, "typescript")],
        ["b.ts"],
    );
    assert.deepEqual([...vanishedNames("cost()\ncost()\n", "cost()\n", others, "typescript")], []);
    for (const [lang, code] of Object.entries({
        go: "func (m *Mux) Cost(a int) {\n}",
        rust: "pub fn cost<T>(a: T) {}",
        python: "    def cost(self):",
        luau: "function Module.cost(a)",
    })) {
        assert.equal(vanishedNames(`${code}\n`, "\n", new Map([["b", new Set(["cost", "Cost"])]]), lang).size, 1, lang);
    }
});

test("local variables and nested keys are not names other files can use", () => {
    const others = new Map([["b.ts", new Set(["total", "retries"])]]);
    assert.equal(
        vanishedNames(
            "function f() {\n  const total = 1\n}\nf({\n      retries: 3,\n})\n",
            "function f() {}\n",
            others,
            "typescript",
        ).size,
        0,
    );
    assert.equal(vanishedNames("export const total = 1\n", "\n", others, "typescript").size, 1);
});

test("an edit whose own file no longer compiles says nothing about precision", () => {
    const score = scoreDrift(
        [
            row({ broken: ["b.ts"], claimed: ["b.ts", "x.ts"], ownErrors: true }),
            row({ broken: ["b.ts"], claimed: ["b.ts", "x.ts"] }),
        ],
        "claimed",
    );
    assert.deepEqual([score.warnedShare, score.precision, score.recall], [1, 0.5, 1]);
});

test("a commit's change is replayed place by place", () => {
    const diff = "@@ -1 +1 @@\n-a\n+A\n@@ -2,0 +3 @@\n+new\n@@ -4 +4,0 @@\n-d\n";
    assert.deepEqual(stepsOf("a\nb\nc\nd\n", "A\nb\nnew\nc\n", diff), [
        "a\nb\nc\nd\n",
        "a\nb\nc\n",
        "a\nb\nnew\nc\n",
        "A\nb\nnew\nc\n",
    ]);
});

test("the everyday sample is half real edits and always the same", () => {
    const edits = Array.from({ length: 80 }, (_, i) =>
        i % 2 ? { commit: `c${i}`, breaks: i % 4 === 1 ? { a: 1 } : {} } : { kind: `kind ${i % 5}`, breaks: {} },
    );
    const sample = sampleOf(edits, 20);
    assert.equal(sample.filter((edit) => edit.commit).length, 10);
    assert.deepEqual(sample, sampleOf(edits, 20));
});

test("each kind of edit changes what it says", () => {
    const text = "export function price(base: number, rate: number): number {\n    return base * rate;\n}\n";
    const answers = {
        files: ["src/a.ts", "src/b.ts"],
        names: ["price"],
        definitions: [[0, 0, "function", 1]],
        refs: [[0, 1, 1, 1]],
        functions: [[[1, 3, 1]], []],
    };
    const made = Object.fromEntries(
        generateEdits({ answers, lang: "typescript", read: () => text, perKind: 1, isTest: () => false }).map((e) => [
            e.kind,
            e.after.split("\n")[0],
        ]),
    );
    assert.equal(made.rename, "export function priceRenamed(base: number, rate: number): number {");
    assert.equal(made.remove, "");
    assert.equal(made.hide, "function price(base: number, rate: number): number {");
    assert.equal(made["add a parameter"], "export function price(added: string, base: number, rate: number): number {");
    assert.equal(made["drop a parameter"], "export function price(base: number): number {");
    assert.equal(made["reorder parameters"], "export function price( rate: number,base: number): number {");
    assert.equal(made["retype a parameter"], "export function price(base: symbol, rate: number): number {");
    assert.equal(made["retype the result"], "export function price(base: number, rate: number): symbol {");
    assert.equal(made["make it async"], "export async function price(base: number, rate: number): Promise<number> {");
    assert.equal(
        made["add an optional parameter"],
        "export function price(base: number, rate: number, added?: string): number {",
    );
    assert.ok(Object.keys({ ...BREAKING, ...HARMLESS }).length >= 13);
});

test("WAYS includes Antigravity tool and script replay, and textOf reads injectSteps", () => {
    assert.ok(WAYS.includes("agy-tool"));
    assert.ok(WAYS.includes("agy-script"));
    assert.equal(
        textOf(
            JSON.stringify({
                injectSteps: [{ systemMessage: { systemMessage: "⚠ contract break: foo is gone -> src/b.ts:L3" } }],
            }),
        ),
        "⚠ contract break: foo is gone -> src/b.ts:L3",
    );
    assert.equal(
        textOf(JSON.stringify({ decision: "continue", reason: "src/b.ts:L3 foo is gone" })),
        "src/b.ts:L3 foo is gone",
    );
    const call = asEditCall("a\nx\nb\nx\nc\n", "a\nx\nb\ny\nc\n");
    assert.equal(call.start_line, 3);
    assert.equal(call.end_line, 5);
});

test("judge separates transient intermediate hunk claims from final-state claims", () => {
    const edit = { file: "src/a.ts", breaks: {}, unsure: [] };
    const files = new Set(["src/a.ts", "src/b.ts", "src/c.ts"]);
    const others = new Map([
        ["src/b.ts", new Set(["foo"])],
        ["src/c.ts", new Set(["bar"])],
    ]);
    // Hunk 1 temporarily broke src/b.ts, hunk 2 restored it, Stop confirmed nothing is broken.
    const moved = judge(edit, {
        replies: ["⚠ contract break: foo is gone -> src/b.ts:L4", ""],
        stop: "",
        files,
        others,
        before: "export function foo() {}\n",
        after: "\nexport function foo() {}\n",
        lang: "typescript",
        name: "hono",
    });
    assert.deepEqual(moved.claimed, []);
    assert.deepEqual(moved.transient, ["src/b.ts"]);

    // When Stop re-confirms the break on the final state, it counts as a final-state claim.
    const kept = judge(
        { ...edit, breaks: { "src/b.ts": true } },
        {
            replies: ["⚠ contract break: foo is gone -> src/b.ts:L4", ""],
            stop: "src/b.ts:L4 foo is gone (changed in src/a.ts)",
            files,
            others,
            before: "export function foo() {}\n",
            after: "",
            lang: "typescript",
            name: "hono",
        },
    );
    assert.deepEqual(kept.claimed, ["src/b.ts"]);
    assert.deepEqual(kept.transient, []);
});

test("legitimate code-break warnings are not penalized as false alarms on text-links edits", () => {
    const edit = {
        kind: "text",
        file: "src/app.py",
        token: "FLASK_DEBUG",
        breaks: {},
        unsure: [],
        judged: ["docs/config.rst", "src/helpers.py"],
    };
    const files = new Set(["src/app.py", "docs/config.rst", "src/helpers.py"]);
    const others = new Map([["src/helpers.py", new Set(["helperFn"])]]);
    const codeBreakOnly = judge(edit, {
        replies: ["⚠ contract break: helperFn is gone -> src/helpers.py:L12"],
        stop: "[plexer] Verify these apparent contract mismatches\nsrc/helpers.py:L12 helperFn is gone (changed in src/app.py)",
        files,
        others,
        before: "def helperFn(): pass\n",
        after: "",
        lang: "python",
        name: "flask",
    });
    assert.deepEqual(codeBreakOnly.claimed, []);
    assert.equal(scoreDrift([codeBreakOnly], "claimed").alarms, 0);

    // Genuine stale/text-drift claims still count on text-links edits.
    const staleWarn = judge(
        { ...edit, breaks: { "docs/config.rst": true } },
        {
            replies: ["⚠ stale: docs/config.rst:L42 still uses FLASK_DEBUG"],
            stop: "src/helpers.py:L12 helperFn is gone (changed in src/app.py)",
            files,
            others,
            before: "FLASK_DEBUG = True\n",
            after: "",
            lang: "python",
            name: "flask",
        },
    );
    assert.deepEqual(staleWarn.claimed, ["docs/config.rst"]);
    assert.match(textClaimLines("docs/config.rst:L10 lacks --strict (changed in src/app.py)"), /docs\/config\.rst/);
    assert.equal(textClaimLines('src/a.ts:L10 Options lacks "timeout" (changed in src/b.ts)'), "");
});
