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
    const root = mkdtempSync(join(tmpdir(), `plexer-w11-ts-field-${prefix}-`));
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

describe("Wave 11 Track 11B: TS destructuring, Pick<T, K>, and union lookup_type field drift", () => {
    test("catches renamed/removed fields in typed destructuring, Pick<T, K>, and union lookup types with 0 FA on Omit and index signatures", async () => {
        await warmGrammars(["a.ts"]);
        const beforeTypes = [
            "export interface Config {",
            "    host: string;",
            "    email?: string;",
            "    port?: number;",
            "}",
            "export interface OpenBag {",
            "    [key: string]: unknown;",
            "    tag?: string;",
            "}",
        ].join("\n");
        const caller = [
            'import type { Config, OpenBag } from "./types.js";',
            "export function fnParam({ email, port = 80 }: Config) { return [email, port]; }",
            "export function varDestruct(raw: unknown) {",
            "    const { email: addr }: Config = raw as Config;",
            "    return addr;",
            "}",
            'export type Picked = Pick<Config, "host" | "email">;',
            'export type Looked = Config["host" | "email"];',
            'export type SafeOmit = Omit<Config, "email">;',
            'export type SafeBagPick = Pick<OpenBag, "tag">;',
            "export function safeBag({ tag }: OpenBag) { return tag; }",
        ].join("\n");
        const root = await makeIndexedRepo("ts-destr-pick", {
            "src/types.ts": beforeTypes,
            "src/caller.ts": caller,
        });

        // Rename `email` -> `contactEmail` on Config (closed interface)
        const afterConfig = beforeTypes.replace("email?: string;", "contactEmail?: string;");
        const breaks = findBreaks(root, "src/types.ts", beforeTypes, afterConfig).map(describeBreak);
        assert.ok(
            breaks.some((b) => b.includes("email") && b.includes("src/caller.ts:L2")),
            `expected param destructuring break at L2, got: ${JSON.stringify(breaks)}`,
        );
        assert.ok(
            breaks.some((b) => b.includes("email") && b.includes("src/caller.ts:L4")),
            `expected var destructuring break at L4, got: ${JSON.stringify(breaks)}`,
        );
        assert.ok(
            breaks.some((b) => b.includes("Config.email") && b.includes("src/caller.ts:L7")),
            `expected Pick<Config, ...> break at L7, got: ${JSON.stringify(breaks)}`,
        );
        assert.ok(
            breaks.some((b) => b.includes("Config.email") && b.includes("src/caller.ts:L8")),
            `expected union lookup_type break at L8, got: ${JSON.stringify(breaks)}`,
        );
        assert.ok(
            !breaks.some((b) => b.includes("src/caller.ts:L9")),
            `Omit<Config, "email"> must not false-alarm at L9, got: ${JSON.stringify(breaks)}`,
        );

        // Rename `tag` -> `label` on OpenBag (has index signature) -> 0 FA!
        const afterBag = beforeTypes.replace("tag?: string;", "label?: string;");
        const bagBreaks = findBreaks(root, "src/types.ts", beforeTypes, afterBag).map(describeBreak);
        assert.deepEqual(
            bagBreaks,
            [],
            `expected 0 FA on interface with index signature, got: ${JSON.stringify(bagBreaks)}`,
        );
    });
});
