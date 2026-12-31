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

afterEach(() => {
    closeSqliteStores();
    while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

describe("Wave 12C: async TS function returning Promise<T> auto-unwrap precision", () => {
    test("returning a newly-async Promise<T> call from an async (): Promise<T> caller does not false-alarm", async () => {
        await warmGrammars(["a.ts"]);
        const dir = mkdtempSync(join(tmpdir(), "plx-w12c-async-"));
        dirs.push(dir);
        const before = "export function compute(): string { return 'ok'; }\n";
        const caller = [
            'import { compute } from "./api";',
            "export async function wrap(): Promise<string> { return compute(); }",
            "export const wrapArrow = async (): Promise<string> => compute();",
        ].join("\n");
        for (const [rel, src] of [
            ["api.ts", before],
            ["caller.ts", caller],
        ]) {
            const full = join(dir, rel);
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, src, "utf8");
        }
        const res = await buildGraph(dir, { silent: true });
        assert.deepEqual(res.errors, []);

        const asyncAfter = "export async function compute(): Promise<string> { return 'ok'; }\n";
        const fpHits = findBreaks(dir, "api.ts", before, asyncAfter).map(describeBreak);
        assert.deepEqual(fpHits, [], `unexpected FA on async Promise<string> return: ${JSON.stringify(fpHits)}`);

        const brokenAfter = "export function compute(): number { return 1; }\n";
        const realHits = findBreaks(dir, "api.ts", before, brokenAfter).map(describeBreak);
        assert.ok(
            realHits.some((h) => h.includes("caller.ts:L2")),
            `expected real return-type break on L2, got: ${JSON.stringify(realHits)}`,
        );
    });
});
