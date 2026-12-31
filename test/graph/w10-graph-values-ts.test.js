import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

const tempDirs = [];

function makeRepo(prefix, files) {
    const root = mkdtempSync(join(tmpdir(), `plexer-w10-${prefix}-`));
    tempDirs.push(root);
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
    return root;
}

async function buildAndLoad(prefix, files) {
    const root = makeRepo(prefix, files);
    const built = await buildGraph(root, { silent: true });
    assert.deepEqual(built.errors, [], `unexpected build errors: ${JSON.stringify(built.errors)}`);
    const graph = loadGraphCached(built.contextDir);
    assert.ok(graph, "expected graph to load");
    return graph;
}

function hasEdge(graph, source, target, relation = null) {
    return graph.edges.some(
        (e) => e.source === source && e.target === target && (relation === null || e.relation === relation),
    );
}

afterEach(() => {
    closeSqliteStores();
    while (tempDirs.length) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe("Wave 10 Track 10A: TS module-value precision and value-space resolution", () => {
    test("reading module constants stored inside exported object literals or class static fields does not emit false transitive references", async () => {
        const graph = await buildAndLoad("ts-stored-obj-fp", {
            "src/patterns.ts": "export const EMAIL_RE = /^[^@]+@[^@]+$/;\n",
            "src/registry.ts": [
                'import { EMAIL_RE } from "./patterns.js";',
                "export const regexes = { email: EMAIL_RE };",
                "export class Holder { static pat = EMAIL_RE; }",
            ].join("\n"),
            "src/consumer.ts": [
                'import { regexes, Holder } from "./registry.js";',
                "export function check(s: string) {",
                "    return regexes.email.test(s) && Holder.pat.test(s);",
                "}",
            ].join("\n"),
        });

        assert.ok(
            hasEdge(graph, "src/consumer.ts#check", "src/registry.ts#regexes", "references"),
            "consumer should reference regexes",
        );
        assert.ok(
            hasEdge(graph, "src/consumer.ts#check", "src/registry.ts#Holder", "references"),
            "consumer should reference Holder",
        );
        assert.ok(
            !hasEdge(graph, "src/consumer.ts#check", "src/patterns.ts#EMAIL_RE"),
            "consumer must NOT falsely reference EMAIL_RE transitively through regexes.email or Holder.pat",
        );
    });

    test("export * dual-namespace barrel prefers valueNode/isInstance value export over same-named interface in value positions", async () => {
        const graph = await buildAndLoad("ts-star-dual", {
            "src/types.ts": "export interface GlobalReg { run(): void; }\n",
            "src/values.ts": [
                'import type { GlobalReg } from "./types.js";',
                "class GlobalRegImpl implements GlobalReg { run() {} }",
                "export const GlobalReg = new GlobalRegImpl();",
            ].join("\n"),
            "src/barrel.ts": ['export * from "./types.js";', 'export * from "./values.js";'].join("\n"),
            "src/app.ts": [
                'import { GlobalReg } from "./barrel.js";',
                "export function useIt(x: GlobalReg) {",
                "    GlobalReg.run();",
                "    return x;",
                "}",
            ].join("\n"),
        });

        assert.ok(
            hasEdge(graph, "src/app.ts#useIt", "src/types.ts#GlobalReg", "references"),
            "type annotation should resolve to types.ts#GlobalReg",
        );
        assert.ok(
            hasEdge(graph, "src/app.ts#useIt", "src/values.ts#GlobalReg", "references"),
            "value use should resolve to values.ts#GlobalReg",
        );
    });
});
