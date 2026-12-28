import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    exprContainsRequire,
    extractAccessChain,
    extractParamNames,
    extractStringLiteral,
    findChunkReturnedFunctionParam,
    findReturnedTableName,
    isChunkReturnedFunction,
    isInitLuau,
    isInsideChunkReturnedFunction,
    isInsideNestedFunction,
    isInsideRequireCall,
    isLuauAstTypeContext,
    nodeLine,
    tableWrapperArg0,
    unwrapExpr,
    unwrapFunctionDef,
    unwrapTableConstructor,
} from "../../src/graph/luau/ast-utils.js";
import { lruMapSet } from "../../src/util/fs.js";
import { isSpanCovered, normalizeRelFile } from "../../src/util/spans.js";
import { buildGraph } from "../../src/graph/build.js";
import { splitExtractionItems, workerCount } from "../../src/graph/extract-files.js";
import { runHealthScan } from "../../src/health/index.js";
import { closeSqliteStores, openSqliteStore } from "../../src/storage/sqlite-store.js";
import { contextDirFor } from "../../src/util/paths.js";

/**
 * Focused unit tests for core hub modules and shared utilities:
 *  - src/graph/luau/ast-utils.js
 *  - src/util/fs.js (lruMapSet) & src/util/spans.js helpers
 */
describe("units: hub module helpers", () => {
    let nextMockId = 1;

    function mkNode(type, opts = {}) {
        const namedChildren = opts.namedChildren ? [...opts.namedChildren] : [];
        const fields = opts.fields ? { ...opts.fields } : {};
        const extraChildren = opts.children ? [...opts.children] : null;
        for (const v of Object.values(fields)) {
            if (v && !namedChildren.includes(v)) namedChildren.push(v);
        }
        const allChildren = extraChildren ?? namedChildren;
        const node = {
            id: opts.id ?? nextMockId++,
            type,
            text: opts.text ?? "",
            startIndex: opts.startIndex ?? 0,
            endIndex: opts.endIndex ?? 0,
            startPosition: opts.startPosition ?? { row: 0, column: 0 },
            parent: null,
            namedChildren,
            children: allChildren,
            namedChildCount: namedChildren.length,
            namedChild(i) {
                return namedChildren[i] ?? null;
            },
            child(i) {
                return allChildren[i] ?? null;
            },
            childForFieldName(name) {
                return fields[name] ?? null;
            },
        };
        for (const c of allChildren) {
            if (c && typeof c === "object") c.parent = node;
        }
        for (const c of namedChildren) {
            if (c && typeof c === "object") c.parent = node;
        }
        return node;
    }

    describe("src/graph/luau/ast-utils.js", () => {
        it("identifies init modules, nodeLine, unwrapExpr, and access chains", () => {
            assert.equal(nodeLine({ startPosition: { row: 4 } }), 5);
            assert.equal(nodeLine(null), undefined);

            assert.equal(isInitLuau("src/ui/init.luau"), true);
            assert.equal(isInitLuau("src/ui/init.server.luau"), true);
            assert.equal(isInitLuau("src/ui/panel.luau"), false);

            const rootId = mkNode("identifier", { text: "Services" });
            const dotNode = mkNode("dot_index_expression", {
                fields: { table: rootId, field: mkNode("identifier", { text: "Audio" }) },
            });
            const methodNode = mkNode("method_index_expression", {
                fields: { table: dotNode, method: mkNode("identifier", { text: "Play" }) },
            });
            const wrapped = mkNode("parenthesized_expression", {
                namedChildren: [mkNode("cast_expression", { namedChildren: [methodNode] })],
            });
            assert.equal(unwrapExpr(wrapped), methodNode);
            assert.deepEqual(extractAccessChain(wrapped), ["Services", "Audio", "Play"]);
        });

        it("unwraps table wrappers, string literals, higher-order function wrappers, and returned tables", () => {
            const innerTable = mkNode("table_constructor");
            const setMetaCall = mkNode("function_call", {
                fields: {
                    name: mkNode("identifier", { text: "setmetatable" }),
                    arguments: mkNode("arguments", {
                        namedChildren: [innerTable, mkNode("identifier", { text: "MyClass" })],
                    }),
                },
            });
            const freezeCallee = mkNode("dot_index_expression", {
                fields: {
                    table: mkNode("identifier", { text: "table" }),
                    field: mkNode("identifier", { text: "freeze" }),
                },
            });
            const freezeCall = mkNode("function_call", {
                fields: {
                    name: freezeCallee,
                    arguments: mkNode("arguments", { namedChildren: [setMetaCall] }),
                },
            });
            assert.equal(tableWrapperArg0(freezeCall), setMetaCall);
            assert.equal(unwrapTableConstructor(freezeCall), innerTable);

            const strNode = mkNode("string", {
                namedChildren: [mkNode("string_content", { text: "  hello  " })],
            });
            assert.equal(extractStringLiteral(mkNode("arguments", { namedChildren: [strNode] })), "hello");

            const fnDef = mkNode("function_definition");
            const memoCall = mkNode("function_call", {
                fields: {
                    name: mkNode("identifier", { text: "memoize" }),
                    arguments: mkNode("arguments", { namedChildren: [fnDef] }),
                },
            });
            assert.equal(unwrapFunctionDef(memoCall), fnDef);

            const chunkReturnTable = mkNode("chunk", {
                namedChildren: [
                    mkNode("return_statement", {
                        namedChildren: [mkNode("expression_list", { namedChildren: [setMetaCall] })],
                    }),
                ],
            });
            assert.equal(findReturnedTableName(chunkReturnTable), "MyClass");
        });

        it("detects chunk-returned functions, params, requires, and Luau type contexts", () => {
            const paramApp = mkNode("parameter", {
                startIndex: 20,
                namedChildren: [
                    mkNode("identifier", { text: "app", startIndex: 20 }),
                    mkNode("identifier", { text: "AppType", startIndex: 25 }),
                ],
                fields: { name: mkNode("identifier", { text: "app", startIndex: 20 }) },
            });
            const params = mkNode("parameters", {
                namedChildren: [paramApp, mkNode("identifier", { text: "ctx", startIndex: 35 })],
            });
            assert.deepEqual(extractParamNames(params), ["app", "ctx"]);

            const reqArg = mkNode("identifier", { text: "SharedMod" });
            const reqCall = mkNode("function_call", {
                fields: {
                    name: mkNode("identifier", { text: "require" }),
                    arguments: mkNode("arguments", { namedChildren: [reqArg] }),
                },
            });
            const nestedFn = mkNode("function_definition", { namedChildren: [reqCall] });
            const chunkFn = mkNode("function_definition", {
                fields: { parameters: params },
                namedChildren: [params, nestedFn],
            });
            const chunk = mkNode("chunk", {
                namedChildren: [
                    mkNode("return_statement", {
                        namedChildren: [mkNode("expression_list", { namedChildren: [chunkFn] })],
                    }),
                ],
            });

            assert.equal(isChunkReturnedFunction(chunkFn), true);
            assert.equal(isChunkReturnedFunction(nestedFn), false);
            assert.equal(isInsideChunkReturnedFunction(reqArg), true);
            assert.equal(isInsideNestedFunction(reqArg), true);
            assert.equal(findChunkReturnedFunctionParam(chunk), "app");
            assert.equal(exprContainsRequire(chunkFn), true);
            assert.equal(isInsideRequireCall(reqArg), true);

            const typeAnnId = paramApp.namedChild(1);
            assert.equal(isLuauAstTypeContext(typeAnnId, []), true);
            const typeFnBody = mkNode("identifier", { text: "T" });
            mkNode("function_declaration", {
                startPosition: { row: 0, column: 0 },
                namedChildren: [typeFnBody],
            });
            assert.equal(isLuauAstTypeContext(typeFnBody, ["export type function Foo(T)"]), true);
        });
    });

    describe("shared lruMapSet and span coverage helpers", () => {
        it("evicts oldest entry and refreshes recency in lruMapSet", () => {
            const m = new Map();
            lruMapSet(m, "a", 1, 2);
            lruMapSet(m, "b", 2, 2);
            lruMapSet(m, "a", 10, 2);
            lruMapSet(m, "c", 3, 2);
            assert.deepEqual(
                [...m.entries()],
                [
                    ["a", 10],
                    ["c", 3],
                ],
            );
        });

        it("normalizes relative paths and checks span coverage in util/spans", () => {
            assert.equal(normalizeRelFile(".\\src\\foo.js"), "src/foo.js");

            const seen = {
                "src/foo.js": [
                    [1, 10],
                    [20, 30],
                ],
            };
            assert.equal(isSpanCovered(seen, "./src/foo.js", 1, 10), true);
            assert.equal(isSpanCovered(seen, "src/foo.js", 1, 20), false);
        });
    });
});

describe("units: shingle reuse across builds", () => {
    test("full builds retain the same similarity hashes across artifact and source size boundaries", async (t) => {
        const source = `export function subtotal(entries, rate) {
        let amount = 0;
        for (const entry of entries) {
            if (entry.valid) amount += entry.price * entry.quantity;
        }
        return Math.max(0, Math.round(amount * rate) - 10);
    }\n`;
        let expected;
        for (const manifest of [false, true]) {
            const repo = mkdtempSync(join(tmpdir(), "plexer-shingles-"));
            const dir = contextDirFor(repo);
            t.after(() => {
                closeSqliteStores(dir);
                rmSync(repo, { recursive: true, force: true });
            });
            if (manifest) writeFileSync(join(repo, "package.json"), '{"name":"ledger","main":"small.js"}');
            writeFileSync(join(repo, "small.js"), source);
            writeFileSync(join(repo, "large.js"), source + "//" + "x".repeat(260_000));
            await buildGraph(repo, { graphOnly: true, computeShingles: true });
            const { db } = openSqliteStore(dir);
            const rows = db.prepare("SELECT file, shingle_hashes_blob AS hashes FROM ast_shingles ORDER BY file").all();
            assert.deepEqual(
                rows.map((r) => r.file),
                ["large.js", "small.js"],
            );
            expected ??= rows[0].hashes;
            assert.ok(expected.length);
            for (const row of rows) assert.deepEqual(row.hashes, expected);
        }
    });

    test("default cold build defers ast_shingles until health scan lazily hydrates them", async (t) => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-lazy-shingles-"));
        const dir = contextDirFor(repo);
        t.after(() => {
            closeSqliteStores(dir);
            rmSync(repo, { recursive: true, force: true });
        });
        const fnBody = (name, arg) =>
            [
                `export function ${name}(${arg}, taxRate, discount) {`,
                "    let subtotal = 0;",
                `    for (const item of ${arg}) {`,
                '        if (!item || typeof item.amount !== "number") continue;',
                "        const adjusted = item.amount * (1 - discount);",
                "        subtotal += adjusted > 0 ? adjusted : 0;",
                "    }",
                "    const withTax = subtotal * (1 + taxRate);",
                "    return Math.round(withTax * 100) / 100;",
                "}",
                "",
            ].join("\n");
        writeFileSync(join(repo, "package.json"), '{"name":"lazy-shingles","type":"module"}\n');
        writeFileSync(join(repo, "a.js"), fnBody("calcLedgerA", "rows"));
        writeFileSync(join(repo, "b.js"), fnBody("calcLedgerB", "items"));

        await buildGraph(repo, { graphOnly: true });
        const store = openSqliteStore(dir, { create: false, readOnly: true });
        const beforeCount = store.db.prepare("SELECT COUNT(*) AS c FROM ast_shingles").get().c;
        assert.equal(beforeCount, 0, "default cold build must defer ast_shingles computation");

        const scan = await runHealthScan(repo, { save: false, noGit: true });
        assert.ok(
            scan.findings.some((f) => f.rule === "ast_clone"),
            "health scan must lazily hydrate shingles and detect ast_clone",
        );
        const afterCount = store.db.prepare("SELECT COUNT(*) AS c FROM ast_shingles").get().c;
        assert.equal(afterCount, 2, "lazy health hydration must persist ast_shingles to SQLite");
    });
});

describe("units: extract-files byte-weighted LPT and byte threshold", () => {
    test("workerCount triggers on >= 512 KB total source bytes even with < 64 files", () => {
        const twelveMedium = Array.from({ length: 12 }, (_, i) => ({ rel: `src/f${i}.ts`, size: 60 * 1024 }));
        assert.ok(workerCount(twelveMedium) >= 2, "720 KB across 12 files must trigger parallel workers");

        const tinyFew = Array.from({ length: 12 }, (_, i) => ({ rel: `src/t${i}.ts`, size: 4 * 1024 }));
        assert.equal(workerCount(tinyFew), 0, "48 KB across 12 files should stay in-process");

        const singleHugeWithTinyTail = [
            { rel: "src/huge.rs", size: 600 * 1024 },
            { rel: "src/tiny.rs", size: 2 * 1024 },
        ];
        assert.equal(
            workerCount(singleHugeWithTinyTail),
            0,
            "single dominant file with tiny tail must not spawn an extra worker",
        );
    });

    test("splitExtractionItems uses byte-weighted LPT to prevent giant-file stragglers", () => {
        const items = [
            { rel: "src/a_small_1.rs", size: 40_000 },
            { rel: "src/a_small_2.rs", size: 40_000 },
            { rel: "src/a_small_3.rs", size: 40_000 },
            { rel: "src/a_small_4.rs", size: 40_000 },
            { rel: "src/b_defs.rs", size: 250_000 },
            { rel: "src/c_med_1.rs", size: 90_000 },
            { rel: "src/c_med_2.rs", size: 90_000 },
            { rel: "src/c_med_3.rs", size: 90_000 },
            { rel: "src/c_med_4.rs", size: 80_000 },
        ];
        const parts = splitExtractionItems(items, 3);
        assert.equal(parts.length, 3);
        const totals = parts.map((p) => p.reduce((s, x) => s + x.size, 0));
        const maxBin = Math.max(...totals);
        const minBin = Math.min(...totals);
        assert.equal(parts.flat().length, items.length);
        assert.ok(
            maxBin - minBin <= 50_000,
            `LPT must balance giant 250KB file cleanly across bins, got totals=${JSON.stringify(totals)}`,
        );
        const giantBin = parts.find((p) => p.some((x) => x.rel === "src/b_defs.rs"));
        assert.equal(giantBin.length, 1, "250KB giant file should sit alone in its own bin while siblings fill others");
    });
});
