import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BATCH_MAX_BYTES, poolTextBlocks, truncateFenceSafeBytes, truncateUtf8Bytes } from "../../src/util/truncate.js";
import { poolBatchOutputs } from "../../src/cli/batch.js";
import { runCli } from "../../src/cli/cli-main.js";
import { executeBatchAction } from "../../src/cli/commands/admin.js";
import { invalidateSessionFilesAfterEdit } from "../../src/cli/commands/context.js";
import { executeReadOrViewAction } from "../../src/cli/commands/read.js";
import { executeExploreAction } from "../../src/cli/commands/search.js";
import { executeDagBatch } from "../../src/cli/dag-batch.js";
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

for (const dag of [false, true]) {
    test(`${dag ? "DAG" : "flat"} batch only publishes session history after output fits`, async (t) => {
        const { ctx, root, session } = sessionFixture(t);
        ctx.cwd = root;
        ctx.runCliFn = runCli;
        session.seenSpans["old.js"] = [[1, 2]];
        writeFileSync(join(root, "large.js"), "const item = 'abc';\n".repeat(40));
        const cmd = "read large.js:L1-L40";
        const payload = [dag ? JSON.stringify([{ id: "readSource", cmd }]) : cmd];
        await executeBatchAction(ctx, payload, { maxBytes: 256 });
        checkBudget(ctx.output, 256);
        assert.match(ctx.output, /truncated/);
        assert.deepEqual(ctx.io.sessionCache.get("test"), { seenSpans: { "old.js": [[1, 2]] } });
        await executeBatchAction(ctx, payload, { maxBytes: 2000 });
        assert.match(ctx.output, /40: const item/);
        assert.deepEqual(ctx.io.sessionCache.get("test").seenSpans["large.js"], [[1, 40]]);
    });
}

test("truncating a mixed batch preserves edit invalidation", async (t) => {
    const { ctx, session } = sessionFixture(t);
    session.seenSpans["old.js"] = [[1, 2]];
    ctx.runCliFn = async (argv, io) => {
        if (argv.includes("patch")) {
            await invalidateSessionFilesAfterEdit({ ...ctx, io }, ["old.js"]);
        } else {
            io.sessionCache.get("test").seenSpans["new.js"] = [[1, 30]];
            io.writeOut("x".repeat(1000));
        }
    };
    await executeBatchAction(ctx, ["read new.js ;; patch old.js:L1 ;; read new.js"], { maxBytes: 256 });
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

test("DAG counts its summary and leaves complete fences around step output", async () => {
    const steps = [
        { id: "a", cmd: "read a.js" },
        { id: "b", cmd: "read b.js" },
    ];
    const run = async () => ({ exitCode: 0, stdout: "```js\n" + "x\n".repeat(500) + "```", stderr: "" });
    for (const maxBytes of [0, 2, 48, 256, 512]) {
        const { output, ran } = await executeDagBatch(steps, run, { maxBytes });
        assert.equal(ran, 2);
        checkBudget(output, maxBytes);
        if (maxBytes >= 256) {
            assert.match(output, /^dag: 2 ran/);
            assert.equal(output.match(/^```js/gm)?.length, 2);
            assert.ok(output.endsWith("\n"));
        }
    }
});
