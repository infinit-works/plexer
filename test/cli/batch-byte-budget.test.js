import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BATCH_MAX_BYTES, poolTextBlocks, truncateFenceSafeBytes, truncateUtf8Bytes } from "../../src/util/truncate.js";
import { adaptiveBatchMaxBytes, poolBatchOutputs } from "../../src/cli/batch.js";
import { runCli } from "../../src/cli/cli-main.js";
import { executeBatchAction } from "../../src/cli/commands/admin.js";
import { invalidateSessionFilesAfterEdit } from "../../src/cli/commands/context.js";
import { executeReadOrViewAction } from "../../src/cli/commands/read.js";
import { executeExploreAction } from "../../src/cli/commands/search.js";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

function checkBudget(text, budget) {
    assert.ok(Buffer.byteLength(text) <= budget, `exceeded ${budget} bytes`);
    assert.doesNotMatch(text, /\uFFFD/);
    assert.equal((text.match(/^[ \t]*```/gm) ?? []).length % 2, 0);
}

function sessionFixture(t) {
    const root = mkdtempSync(join(tmpdir(), "plexer-session-cap-"));
    t.after(() => {
        closeSqliteStores();
        rmSync(root, { recursive: true, force: true });
    });
    const sessionCache = new Map([["test", { seenSpans: {} }]]);
    sessionCache._deferDiskWrite = true;
    const ctx = {
        io: { sessionCache },
        getSessionId: () => "test",
        queryRoot: () => root,
        getGlobalDir: () => undefined,
        refreshBefore: async () => {},
        splitTrailingDir: (rawList) => ({ rawList }),
        outLine: (text) => {
            ctx.output = text + "\n";
        },
        writeOut: (text) => {
            ctx.output = text;
        },
    };
    return { ctx, root, session: sessionCache.get("test") };
}

test("batch commits exact surviving spans on truncation (full sibling + truncated prefix only)", async (t) => {
    const { ctx, root, session } = sessionFixture(t);
    ctx.cwd = root;
    ctx.runCliFn = runCli;
    session.seenSpans["old.js"] = [[1, 2]];
    writeFileSync(join(root, "small.js"), "const s1 = 1;\nconst s2 = 2;\n");
    writeFileSync(join(root, "large.js"), "const item = 'abc';\n".repeat(40));
    await executeBatchAction(ctx, ["read small.js:L1-L2 ;; read large.js:L1-L40"], { maxBytes: 420 });
    checkBudget(ctx.output, 420);
    const mCutoff = /truncated in batch at L(\d+); next: `plexer read large\.js:L(\d+)-L40`/.exec(ctx.output);
    assert.ok(mCutoff, `expected smart truncation footer without 'or --full', got:\n${ctx.output}`);
    assert.doesNotMatch(ctx.output, /or --full/);
    const cutoff = Number(mCutoff[1]);
    assert.equal(Number(mCutoff[2]), cutoff + 1);
    assert.ok(cutoff >= 1 && cutoff < 40);
    const afterTruncState = ctx.io.sessionCache.get("test");
    const afterTrunc = afterTruncState.seenSpans;
    assert.deepEqual(afterTrunc["old.js"], [[1, 2]]);
    assert.deepEqual(afterTrunc["small.js"], [[1, 2]]);
    assert.deepEqual(afterTrunc["large.js"], [[1, cutoff]]);
    assert.ok(afterTruncState.seenMtimes?.["small.js"] > 0, "expected seenMtimes stamped for surviving small.js");
    assert.ok(afterTruncState.seenMtimes?.["large.js"] > 0, "expected seenMtimes stamped for surviving large.js");
    await executeBatchAction(ctx, ["read large.js:L1-L40"], { maxBytes: 2000 });
    assert.match(ctx.output, /40: const item/);
    assert.deepEqual(ctx.io.sessionCache.get("test").seenSpans["large.js"], [[1, 40]]);
});

test("truncating a mixed batch preserves edit invalidation", async (t) => {
    const { ctx, session } = sessionFixture(t);
    session.seenSpans["old.js"] = [[1, 2]];
    ctx.runCliFn = async (argv, io) => {
        if (argv.includes("patch")) {
            await invalidateSessionFilesAfterEdit({ ...ctx, io }, ["old.js"]);
        } else if (argv.includes("old.js")) {
            io.sessionCache.get("test").seenSpans["old.js"] = [[1, 2]];
            io.writeOut("old.js:L1-L2 (of 2 lines)\n```\n1: const a = 1;\n2: const b = 2;\n```\n");
        } else {
            io.sessionCache.get("test").seenSpans["new.js"] = [[1, 30]];
            io.writeOut("x".repeat(1000));
        }
    };
    await executeBatchAction(ctx, ["read old.js ;; patch old.js:L1 ;; read new.js"], { maxBytes: 256 });
    assert.deepEqual(ctx.io.sessionCache.get("test").seenSpans, {});
});

test("a read does not repeat what explore printed in the same session, until the file changes", async (t) => {
    const { ctx, root, session } = sessionFixture(t);
    Object.assign(ctx, {
        cwd: root,
        exit: (code) => assert.fail(`exit ${code}: ${ctx.output}`),
        errLine: (text) => {
            ctx.output = text;
        },
    });
    const source = (value) =>
        `export function quantityValue() {\n${"    // step\n".repeat(20)}    return ${value};\n}\n`;
    const readBoth = () => executeReadOrViewAction(ctx, ["demo.js:L1-L23", "other.js:L1-L1"], {});
    writeFileSync(join(root, "demo.js"), source(1));
    writeFileSync(join(root, "other.js"), "export const other = 1;\n");
    await buildGraph(root, { force: true });
    await executeExploreAction(ctx, ["quantityValue"], {});
    assert.match(ctx.output, /return 1;/);
    assert.deepEqual(session.seenSpans["demo.js"], [[1, 23]]);
    await readBoth();
    assert.match(ctx.output, /\[seen: demo\.js:L1-L23/);
    writeFileSync(join(root, "demo.js"), source(20));
    await readBoth();
    assert.match(ctx.output, /return 20;/);
});

test("folded reads only mark complete output as seen", async (t) => {
    const { ctx, root, session } = sessionFixture(t);
    writeFileSync(join(root, "demo.js"), "const a = 1;\n".repeat(40));
    await executeReadOrViewAction(ctx, ["demo.js"], { fold: true, maxBytes: 128 });
    checkBudget(ctx.output, 128);
    assert.match(ctx.output, /truncated/);
    assert.deepEqual(session.seenSpans, {});
    await executeReadOrViewAction(ctx, ["demo.js"], { fold: true });
    assert.deepEqual(session.seenSpans["demo.js"], [[1, 41]]);
});

test("batch includes separators and the trailing newline in its shared cap", () => {
    const blocks = Array.from({ length: 8 }, (_, n) => `item${n} ` + "文😀".repeat(4096));
    for (const budget of [256, BATCH_MAX_BYTES]) {
        const output = poolBatchOutputs(blocks, budget);
        checkBudget(output, budget);
        assert.deepEqual(
            output.match(/item\d/g),
            blocks.map((s) => s.slice(0, 5)),
        );
        assert.ok(output.endsWith("\n"));
        checkBudget(poolBatchOutputs(Array(8).fill("short\n".repeat(250)), budget), budget);
    }
    assert.equal(poolBatchOutputs([" a ", "", "b"], 5), "a\n\nb\n");
    checkBudget(poolBatchOutputs(Array(300).fill("x"), 256), 256);
});

test("pool preserves short blocks and redistributes their unused bytes in order", () => {
    const blocks = ["a\n", "x".repeat(20000), "\nlast"];
    const result = poolTextBlocks(blocks, 14000);
    assert.equal(result[0], blocks[0]);
    assert.equal(result[2], blocks[2]);
    assert.ok(result[1].length > 13000);
    checkBudget(result.join("\n\n"), 14000);
    assert.deepEqual(poolTextBlocks(blocks, 30000), blocks);
});

test("a minimum line count or oversized suffix cannot override a tiny UTF-8 cap", () => {
    const text = "  ```js\n" + "🍐".repeat(4096) + "\n```";
    for (let budget = 0; budget <= 128; budget++) {
        checkBudget(
            truncateFenceSafeBytes(text, budget, {
                minKeepLines: 2,
                footer: "… truncated",
                reserveBytes: 0,
            }),
            budget,
        );
        checkBudget(truncateUtf8Bytes("🍐".repeat(40), budget, "… truncated"), budget);
        checkBudget(poolBatchOutputs([text, text], budget), budget);
    }
    assert.equal(truncateUtf8Bytes("ab🍐c", 5), "ab…");
});

test("adaptiveBatchMaxBytes keeps compact --fold/--focus/--skeleton reads at BATCH_MAX_BYTES", () => {
    assert.equal(
        adaptiveBatchMaxBytes([
            ["grep", "needle"],
            ["read", "src/a.js", "--skeleton"],
        ]),
        BATCH_MAX_BYTES,
    );
    assert.equal(
        adaptiveBatchMaxBytes([
            ["grep", "needle"],
            ["read", "src/a.js", "--fold", "--focus", "targetFn"],
        ]),
        BATCH_MAX_BYTES,
    );
    assert.equal(
        adaptiveBatchMaxBytes([
            ["read", "src/a.js", "--focus", "targetFn"],
            ["read", "src/b.js", "--skeleton"],
        ]),
        BATCH_MAX_BYTES,
    );
    assert.equal(adaptiveBatchMaxBytes([["read", "src/a.js:L1-L50"]]), 11200);
});

test("poolBatchOutputs compacts distant folded runs before truncating and emits exact read continuation lines", () => {
    const foldedHeader = "src/mega.js (1800L · AST-folded focus=[targetFn] · 80 folded)\n```";
    const foldedLines = [];
    for (let i = 1; i <= 75; i++) {
        const s = i * 20;
        foldedLines.push(`L${s}-L${s + 18}  export function helper_${i}(argOne, argTwo)  // [folded 19L]`);
    }
    foldedLines.push("1520: export function targetFn(v) {", "1521:     return v * 7;", "1522: }");
    const bigFoldBlock = `${foldedHeader}\n${foldedLines.join("\n")}\n\`\`\``;
    const siblingGrep = "src/mega.js:1520: export function targetFn(v) {";
    let truncated = false;
    const pooledFold = poolBatchOutputs([bigFoldBlock, siblingGrep], 2200, () => {
        truncated = true;
    });
    checkBudget(pooledFold, 2200);
    assert.equal(truncated, false, "compacting distant folded runs should avoid hard truncation");
    assert.match(pooledFold, /return v \* 7;/);
    assert.match(pooledFold, /symbols folded/);
    assert.match(pooledFold, /src\/mega\.js:1520:/);

    const verbatimBody = Array.from(
        { length: 120 },
        (_, i) => `${i + 1}: const row_${i + 1} = "${"z".repeat(48)}";`,
    ).join("\n");
    const bigReadBlock = `src/wide.js:L1-L120 (of 500 lines)\n\`\`\`\n${verbatimBody}\n\`\`\``;
    const smallCallers = "callers of wideFn:\n  src/app.js:12  runWide()";
    let readTruncated = false;
    const pooledRead = poolBatchOutputs([bigReadBlock, smallCallers], 2400, () => {
        readTruncated = true;
    });
    checkBudget(pooledRead, 2400);
    assert.equal(readTruncated, true);
    assert.match(pooledRead, /callers of wideFn:/, "small sibling callers block must stay intact");
    const mNext = /truncated in batch at L(\d+); next: `plexer read src\/wide\.js:L(\d+)-L120`/.exec(pooledRead);
    assert.ok(mNext, `expected exact continuation footer, got:\n${pooledRead}`);
    const cutoff = Number(mNext[1]);
    assert.equal(Number(mNext[2]), cutoff + 1);
    assert.match(pooledRead, new RegExp(`^${cutoff}: const row_${cutoff} =`, "m"));
    assert.doesNotMatch(pooledRead, new RegExp(`^${cutoff + 1}: const row_${cutoff + 1} =`, "m"));

    // Multi-file read block truncated inside the SECOND file names the second file in its continuation footer.
    const multiFileRead = [
        "src/first.js:L1-L3 (of 3 lines)\n```\n1: export const a = 1;\n2: export const b = 2;\n3: export const c = 3;\n```",
        `src/second.js:L1-L80 (of 200 lines)\n\`\`\`\n${Array.from({ length: 80 }, (_, i) => `${i + 1}: const secondRow_${i + 1} = "${"q".repeat(42)}";`).join("\n")}\n\`\`\``,
    ].join("\n\n");
    const pooledMulti = poolBatchOutputs([multiFileRead, smallCallers], 1800);
    checkBudget(pooledMulti, 1800);
    assert.match(pooledMulti, /next: `plexer read src\/second\.js:L\d+-L80`/);

    // Audit #1: Complete verbatim block followed by truncated AST-folded block must NEVER point cursor back at first file.
    const completeFirst = [
        "src/a.js:L1-L10 (of 10 lines)",
        "```",
        ...Array.from({ length: 10 }, (_, i) => `${i + 1}: export const a_${i + 1} = ${i + 1};`),
        "```",
    ].join("\n");
    const bigSecondFolded = [
        "src/b.js (300L · AST-folded focus=[beta] · 12 folded)",
        "```",
        ...Array.from({ length: 30 }, (_, i) => `${i + 1}: const betaRow_${i + 1} = "${"m".repeat(40)}";`),
        "```",
    ].join("\n");
    const mixedVerbatimThenFolded = `${completeFirst}\n\n${bigSecondFolded}`;
    const pooledMixed1 = poolBatchOutputs([mixedVerbatimThenFolded], 900);
    checkBudget(pooledMixed1, 900);
    assert.doesNotMatch(pooledMixed1, /plexer read src\/a\.js:/, "must not point cursor at already-complete src/a.js");
    assert.match(pooledMixed1, /truncated in batch, rerun separately with --full/);

    // Audit #1b: AST-folded block followed by truncated verbatim block still emits exact continuation cursor for 2nd file.
    const compactFoldedFirst = [
        "src/a.js (300L · AST-folded outline · 4 folded)",
        "```",
        "1: // hdr",
        "L3-L100  function alpha()  // [folded 98L]",
        "```",
        "(auto-folded in batch; use :Lx-Ly or --full for verbatim)",
    ].join("\n");
    const bigVerbatimSecond = [
        "src/b.js:L1-L80 (of 200 lines)",
        "```",
        ...Array.from({ length: 80 }, (_, i) => `${i + 1}: const bRow_${i + 1} = "${"k".repeat(42)}";`),
        "```",
    ].join("\n");
    const pooledMixed2 = poolBatchOutputs([`${compactFoldedFirst}\n\n${bigVerbatimSecond}`], 1400);
    checkBudget(pooledMixed2, 1400);
    const mMixed2 = /truncated in batch at L(\d+); next: `plexer read src\/b\.js:L(\d+)-L80`/.exec(pooledMixed2);
    assert.ok(mMixed2, `expected smart cursor for src/b.js, got:\n${pooledMixed2}`);
    assert.equal(Number(mMixed2[2]), Number(mMixed2[1]) + 1);

    // Audit #2: Tight boundary budgets where longer smart footer pushes lines out must NEVER emit an unverified lying cursor.
    const boundaryTwoFile = [
        "src/first.js:L1-L3 (of 3 lines)",
        "```",
        "1: const x = 1;",
        "2: const y = 2;",
        "3: const z = 3;",
        "```",
        "",
        "src/second-module.js:L1-L80 (of 200 lines)",
        "```",
        ...Array.from({ length: 80 }, (_, i) => `${i + 1}: const row_${i + 1} = "${"w".repeat(36)}";`),
        "```",
    ].join("\n");
    for (let budget = 220; budget <= 360; budget += 2) {
        const out = poolBatchOutputs([boundaryTwoFile], budget);
        checkBudget(out, budget);
        const m = /truncated in batch at L(\d+); next: `plexer read ([^\s:`]+):L(\d+)-L(\d+)`/.exec(out);
        if (m) {
            const cutoff = Number(m[1]);
            const file = m[2];
            assert.equal(Number(m[3]), cutoff + 1, `budget=${budget}`);
            assert.match(out, new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:L1-L`), `budget=${budget}`);
            assert.match(
                out,
                new RegExp(`^${cutoff}: `, "m"),
                `budget=${budget}: cutoff L${cutoff} must actually be printed`,
            );
            assert.doesNotMatch(
                out,
                new RegExp(`^${cutoff + 1}: const row_${cutoff + 1}`, "m"),
                `budget=${budget}: L${cutoff + 1} must not already be printed`,
            );
        }
    }
});
