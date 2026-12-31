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
    const root = mkdtempSync(join(tmpdir(), `plexer-w9-${prefix}-`));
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

describe("Wave 9 Track 9A: Rust attribute value uses, TS package src/ exports, and valueNode leak guard", () => {
    test("Rust attributes emit lexical uses for #[doc = CONST], #![doc = concat!(A, B)], #[cfg_attr], #[deprecated], and custom attrs", async () => {
        const graph = await buildAndLoad("rs-attrs", {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
            "src/docs.rs": [
                'pub const CRATE_DOC: &str = "crate";',
                'pub const ITEM_DOC: &str = "item";',
                'pub const EXTRA_DOC: &str = "extra";',
                'pub const DEPR_MSG: &str = "old";',
                'pub const CFG_DOC: &str = "cfg";',
                'pub const ATTR_VAL: &str = "val";',
                'pub const UNUSED_CONST: &str = "unused";',
            ].join("\n"),
            "src/lib.rs": ["pub mod docs;", "pub mod consumer;"].join("\n"),
            "src/consumer.rs": [
                '#![doc = concat!(crate::docs::CRATE_DOC, "\\n")]',
                "use crate::docs::{ITEM_DOC, EXTRA_DOC, DEPR_MSG, CFG_DOC, ATTR_VAL};",
                "",
                "#[doc = ITEM_DOC]",
                "#[cfg_attr(doc, doc = concat!(CFG_DOC, EXTRA_DOC))]",
                "#[deprecated(note = DEPR_MSG)]",
                "#[my_custom_attr(default = ATTR_VAL, UNUSED_CONST)]",
                "pub fn documented() {}",
            ].join("\n"),
        });

        const src = "src/consumer.rs";
        assert.ok(hasEdge(graph, src, "src/docs.rs#CRATE_DOC"), "inner #![doc = concat!(crate::docs::CRATE_DOC)]");
        assert.ok(hasEdge(graph, src, "src/docs.rs#ITEM_DOC"), "outer #[doc = ITEM_DOC]");
        assert.ok(hasEdge(graph, src, "src/docs.rs#CFG_DOC"), "#[cfg_attr(doc, doc = concat!(CFG_DOC, ...))]");
        assert.ok(hasEdge(graph, src, "src/docs.rs#EXTRA_DOC"), "#[cfg_attr(doc, doc = concat!(..., EXTRA_DOC))]");
        assert.ok(hasEdge(graph, src, "src/docs.rs#DEPR_MSG"), "#[deprecated(note = DEPR_MSG)]");
        assert.ok(hasEdge(graph, src, "src/docs.rs#ATTR_VAL"), "custom attr = ATTR_VAL");
        assert.ok(
            !hasEdge(graph, src, "src/docs.rs#UNUSED_CONST"),
            "unimported ALL_CAPS in custom attr must stay strictly lexical (no false edge)",
        );
    });

    test("TS package.json exports pointing to root-built paths resolve to src/ equivalents", async () => {
        const graph = await buildAndLoad("ts-pkg-src", {
            "package.json": JSON.stringify({
                name: "@acme/schema",
                exports: {
                    "./mini": {
                        import: "./v4/mini/index.js",
                        types: "./v4/mini/index.d.ts",
                    },
                },
            }),
            "src/v4/mini/index.ts": [
                "export const MINI_VERSION = 4;",
                "export function parseMini(x: string): number { return x.length; }",
            ].join("\n"),
            "src/app.ts": [
                'import { MINI_VERSION, parseMini } from "@acme/schema/mini";',
                "export function run(s: string) {",
                "    return parseMini(s) + MINI_VERSION;",
                "}",
            ].join("\n"),
        });

        assert.ok(
            hasEdge(graph, "src/app.ts#run", "src/v4/mini/index.ts#MINI_VERSION", "references"),
            "package export subpath should resolve module value under src/",
        );
        assert.ok(
            hasEdge(graph, "src/app.ts#run", "src/v4/mini/index.ts#parseMini", "calls"),
            "package export subpath should resolve function under src/",
        );
    });

    test("Evaluator.result clears valueNode so calling a function returning an exported singleton does not attribute the caller", async () => {
        const graph = await buildAndLoad("ts-valuenode-guard", {
            "src/registry.ts": [
                "export class Registry {",
                "    get(k: string): number { return k.length; }",
                "}",
                "export const globalRegistry = new Registry();",
            ].join("\n"),
            "src/factory.ts": [
                'import { globalRegistry } from "./registry.js";',
                "export function getRegistry() {",
                "    return globalRegistry;",
                "}",
            ].join("\n"),
            "src/caller.ts": [
                'import { getRegistry } from "./factory.js";',
                "export function lookup(k: string) {",
                "    return getRegistry().get(k);",
                "}",
            ].join("\n"),
        });

        assert.ok(
            hasEdge(graph, "src/factory.ts#getRegistry", "src/registry.ts#globalRegistry", "references"),
            "direct user factory.ts should reference globalRegistry",
        );
        assert.ok(
            hasEdge(graph, "src/caller.ts#lookup", "src/registry.ts#Registry.get", "calls"),
            "caller.ts should still resolve Registry.get through return type",
        );
        assert.ok(
            !hasEdge(graph, "src/caller.ts#lookup", "src/registry.ts#globalRegistry"),
            "caller.ts must NOT falsely reference globalRegistry via getRegistry() return value",
        );
    });
});
