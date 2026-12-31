import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

const tempDirs = [];

async function buildAndLoad(prefix, files) {
    const root = mkdtempSync(join(tmpdir(), `plexer-w10-rs-macro-${prefix}-`));
    tempDirs.push(root);
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
    const built = await buildGraph(root, { silent: true });
    assert.deepEqual(built.errors, []);
    const graph = loadGraphCached(built.contextDir);
    assert.ok(graph);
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

describe("Wave 10 Track 10C: Rust localized macro-rewrite repair and chunk-batched parseMacros", () => {
    test("preserves call & const links across 40+ macros in files with item-level macro syntax errors and block macros", async () => {
        const manyAsserts = Array.from({ length: 40 }, (_, i) => `    assert_eq!(helper(${i}), BASE_VAL);`).join("\n");
        const graph = await buildAndLoad("chunk-repair", {
            "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
            "src/defs.rs": ["pub const BASE_VAL: usize = 7;", "pub fn helper(x: usize) -> usize { x + BASE_VAL }"].join(
                "\n",
            ),
            "src/lib.rs": [
                "pub mod defs;",
                "use crate::defs::{BASE_VAL, helper};",
                "macro_rules! item_gen { ($n:ident, $e:expr) => { pub fn $n() -> usize { $e } }; }",
                "item_gen!(generated_one, helper(1));",
                "pub fn run_all() {",
                manyAsserts,
                '    let _ = format!("{BASE_VAL}");',
                "    let _ = vec![1, 2, 3];",
                "}",
                "cfg_if::cfg_if! {",
                "    if #[cfg(unix)] {",
                "        pub fn on_unix() -> usize { helper(2) }",
                "    }",
                "}",
            ].join("\n"),
        });

        assert.ok(
            hasEdge(graph, "src/lib.rs#run_all", "src/defs.rs#helper", "calls"),
            "run_all must link calls -> helper through batched/repaired macros",
        );
        assert.ok(
            hasEdge(graph, "src/lib.rs#run_all", "src/defs.rs#BASE_VAL", "references"),
            "run_all must link references -> BASE_VAL through batched/repaired macros",
        );
        assert.ok(
            hasEdge(graph, "src/lib.rs#on_unix", "src/defs.rs#helper", "calls"),
            "cfg_if! block macro must still link calls -> helper",
        );
    });
});
