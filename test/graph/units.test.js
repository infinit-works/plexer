import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASK_CHANNELS, bagLen, buildChannelPostings, emptyFieldLens, encodeDocTermsBlob, encodeWorkerAskFile, recordNodeCompoundVocab, recordNodeVocabFromChannels } from "../../src/ask/worker-encode.js";
import { BREADTH_UNQUOTE, collectBreadthDesc, CONTAINER_DEF_KINDS, enclosingContainerDef, firstBreadthDesc, pushHeritageEdge, resolveBreadthNodeBindings } from "../../src/graph/breadth/shared.js";
import { collectBindings, goReceiverTypeOf, goReceiverVarOf, phpClosureName, R_ASSIGN_OPS, R_RIGHT_ASSIGN_OPS, resolveRecvFactory, resolveRecvType } from "../../src/graph/extract/bindings.js";
import { exprContainsRequire, extractAccessChain, extractParamNames, extractStringLiteral, findChunkReturnedFunctionParam, findReturnedTableName, isChunkReturnedFunction, isInitLuau, isInsideChunkReturnedFunction, isInsideNestedFunction, isInsideRequireCall, isLuauAstTypeContext, nodeLine, tableWrapperArg0, unwrapExpr, unwrapFunctionDef, unwrapTableConstructor } from "../../src/graph/luau/ast-utils.js";
import { lruMapSet } from "../../src/util/fs.js";
import { isSpanCovered, normalizeRelFile } from "../../src/util/spans.js";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores, openSqliteStore } from "../../src/storage/sqlite-store.js";
import { contextDirFor } from "../../src/util/paths.js";

/**
 * Focused unit tests for core hub modules and shared utilities:
 *  - src/ask/worker-encode.js
 *  - src/graph/breadth/shared.js
 *  - src/graph/extract/bindings.js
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
        if (v && !namedChildren.includes(v))
            namedChildren.push(v);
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
        if (c && typeof c === "object")
            c.parent = node;
    }
    for (const c of namedChildren) {
        if (c && typeof c === "object")
            c.parent = node;
    }
    return node;
}

describe("src/ask/worker-encode.js", () => {
    it("exposes all 8 channels, zeroed fieldLens, and bagLen for Map/Array", () => {
        assert.equal(ASK_CHANNELS.length, 8);
        assert.deepEqual(emptyFieldLens(), {
            name: 0,
            path: 0,
            sig: 0,
            summary: 0,
            literals: 0,
            body: 0,
            stem: 0,
            exact_ident: 0,
        });
        assert.equal(bagLen(new Map([["a", 2], ["b", 3]])), 5);
        assert.equal(bagLen([["a", 1], ["b", 4]]), 5);
        assert.equal(bagLen(null), 0);
    });

    it("records compound vocabulary for basenames, prefixed symbols, and qualified owners", () => {
        const compounds = new Map();
        recordNodeCompoundVocab(
            { kind: "function", path: "src/auth/tokenManager.js", name: "handleRefreshToken", owner: "Session" },
            compounds,
        );
        assert.equal(compounds.get("tokenmanager"), "tokenManager");
        assert.equal(compounds.get("handlerefreshtoken"), "handleRefreshToken");
        assert.equal(compounds.get("refreshtoken"), "handleRefreshToken");

        const qual = new Map();
        recordNodeCompoundVocab(
            { kind: "method", path: "src/db.js", name: "query", owner: "Storage" },
            qual,
        );
        assert.equal(qual.get("storagquery"), "Storage.query");

        // Owner.method compounds need >= 8 stemmed chars; full stems keep `Command.run` (RA-044)
        const commandRun = new Map();
        recordNodeCompoundVocab(
            { kind: "method", path: "src/cmd.js", name: "run", owner: "Command" },
            commandRun,
        );
        assert.deepEqual([...commandRun], [["commandrun", "Command.run"]]);

        const skippedOwner = new Map();
        recordNodeCompoundVocab({ kind: "method", path: "src/cmd.js", name: "run", owner: "Cmd" }, skippedOwner);
        recordNodeCompoundVocab({ kind: "method", path: "src/cmd.js", name: "run", owner: "exports" }, skippedOwner);
        assert.equal(skippedOwner.size, 0, "short qualified keys and module/exports owners are skipped");
    });

    it("builds channel postings with pathCache and pool reuse, isolating body stems", () => {
        const pathCache = { path: null, pathMap: null, pathExactMap: null, pathVocabTokens: null };
        const pool = {
            name: new Map(), sig: new Map(), summary: new Map(), body: new Map(),
            literals: new Map(), stem: new Map(), exact_ident: new Map(),
        };
        const doc = {
            kind: "function",
            path: "src/orders/checkoutFlow.js",
            name: "processPayment",
            signature: "(orderId: string)",
            summary: "Validates card details",
        };
        const { channels, fieldLens } = buildChannelPostings(
            doc,
            'const status = "PAYMENT_OK"; return validatingPayments(orderId);',
            pathCache,
            pool,
        );
        assert.equal(pathCache.path, doc.path);
        assert.ok(fieldLens.name > 0);
        assert.ok(fieldLens.path > 0);
        assert.ok(fieldLens.literals > 0);
        assert.ok(channels.literals.has("payment_ok"));
        assert.ok(channels.body.has("validating"));
        assert.ok(channels.stem.size > 0);
        // Path-only token must not leak into body stem channel.
        assert.equal(channels.stem.has("checkout"), false);

        const vocabCounts = new Map();
        const tmpCompounds = new Map();
        recordNodeVocabFromChannels(doc, channels.path, channels.name, pathCache, tmpCompounds, vocabCounts);
        assert.ok(vocabCounts.get("name_tok\0process") >= 1);
        assert.ok(vocabCounts.get("path_tok\0orders") >= 1);
        assert.ok(Array.isArray(pathCache.pathVocabTokens));

        const blobCopy = encodeDocTermsBlob(channels, true);
        assert.ok(blobCopy instanceof Uint8Array);
        assert.ok(blobCopy.byteLength > 0);
    });

    it("writes every worker field length even for skipped terms and empty channels", () => {
        const nodes = [
            { kind: "doc", path: "api/read.md", name: "readRecord", signature: "read(id)", summary: "read twice", body_text: 'read read "sample" 123' },
            { kind: "doc", path: "", body_text: "x".repeat(65536) },
            { kind: "doc", path: "", body_text: "" },
        ];
        const fields = ["name", "path", "sig", "summary", "literals", "body", "exact_ident"];
        const expected = nodes.map((node) => buildChannelPostings(node, node.body_text).fieldLens);
        for (const dict of [null, { chMaps: ASK_CHANNELS.map(() => new Map()), entries: [] }]) {
            const offsets = [];
            const bytes = encodeWorkerAskFile(nodes, null, offsets, dict);
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            assert.equal(offsets.length, nodes.length);
            for (const [i, offset] of offsets.entries()) {
                for (const [j, field] of fields.entries()) {
                    assert.equal(view.getUint16(offset + 2 * j, true), expected[i][field], field);
                }
            }
        }
    });

    it("packs worker ask file payloads with offsets and optional workerDict", () => {
        assert.equal(encodeWorkerAskFile([], new Map()), null);

        const nodes = [
            {
                kind: "function",
                path: "src/cache/lruStore.js",
                name: "evictOldestEntry",
                signature: "(cache)",
                summary: "Evicts LRU entry",
                body_text: 'if (cache.size > limit) return "evicted";',
            },
            {
                kind: "doc",
                path: "docs/cache.md",
                name: "cache-doc",
                body_text: "Documentation for LRU eviction",
            },
        ];
        const vocabCounts = new Map();
        const offsets = [];
        const workerDict = {
            chMaps: Array.from({ length: ASK_CHANNELS.length }, () => new Map()),
            entries: [],
        };
        const packed = encodeWorkerAskFile(nodes, vocabCounts, offsets, workerDict);
        assert.ok(packed instanceof Uint8Array);
        assert.ok(packed.byteLength > 44);
        assert.equal(offsets.length, 2);
        assert.equal(offsets[0], 0);
        const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
        for (const [i, offset] of offsets.entries()) {
            assert.equal(view.getUint32(offset + 14, true), 0);
            const count = view.getUint32(offset + 18, true);
            assert.ok(count > 0);
            assert.equal(offset + 22 + count * 6, offsets[i + 1] ?? packed.byteLength);
        }
        const plain = encodeWorkerAskFile([nodes[1]], null);
        const header = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
        assert.ok(header.getUint32(14, true) > 0);
        assert.equal(nodes[0].body_text, undefined);
        assert.equal(nodes[1].body_text, "Documentation for LRU eviction");
        assert.ok(workerDict.entries.length > 0);
        assert.ok(vocabCounts.size > 0);
    });
});

describe("src/graph/breadth/shared.js", () => {
    it("unquotes literals and traverses breadth AST descriptors with stopAt pruning", () => {
        assert.equal(BREADTH_UNQUOTE('" hello "'), "hello");
        assert.equal(BREADTH_UNQUOTE("`pkg/mod`"), "pkg/mod");
        assert.equal(BREADTH_UNQUOTE("'single'"), "single");

        const innerSkipId = mkNode("identifier", { text: "skipped" });
        const nestedFn = mkNode("function_declaration", { namedChildren: [innerSkipId] });
        const keepId = mkNode("identifier", { text: "kept" });
        const root = mkNode("block", { namedChildren: [keepId, nestedFn] });

        assert.equal(firstBreadthDesc(root, "identifier"), keepId);
        assert.equal(firstBreadthDesc(root, "missing_type"), null);
        assert.equal(firstBreadthDesc(null, "identifier"), null);

        const all = collectBreadthDesc(root, "identifier");
        assert.deepEqual(all.map((n) => n.text), ["kept", "skipped"]);

        const pruned = collectBreadthDesc(root, "identifier", [], new Set(["function_declaration"]));
        assert.deepEqual(pruned.map((n) => n.text), ["kept"]);
    });

    it("resolves narrowest enclosingContainerDef, records heritage edges, and caches bindings", () => {
        assert.ok(CONTAINER_DEF_KINDS.has("class"));
        const defs = [
            { id: "src/a.ts#Outer", kind: "class", startIndex: 0, endIndex: 200 },
            { id: "src/a.ts#Outer.Inner", kind: "struct", startIndex: 40, endIndex: 120 },
            { id: "src/a.ts#fn", kind: "function", startIndex: 50, endIndex: 100 },
        ];
        assert.equal(enclosingContainerDef(defs, 80)?.id, "src/a.ts#Outer.Inner");
        assert.equal(enclosingContainerDef(defs, 150)?.id, "src/a.ts#Outer");
        assert.equal(enclosingContainerDef(defs, 250), null);

        const rawEdges = [];
        const heritageNode = mkNode("type_identifier", { startIndex: 80, startPosition: { row: 9, column: 2 } });
        pushHeritageEdge(defs, rawEdges, "src/a.ts", heritageNode, "extends", " BaseClass ");
        pushHeritageEdge(defs, rawEdges, "src/a.ts", heritageNode, "implements", "   ");
        pushHeritageEdge(defs, rawEdges, "src/a.ts", mkNode("type_identifier", { startIndex: 300, startPosition: { row: 20, column: 0 } }), "implements", "IFoo");
        assert.deepEqual(rawEdges, [
            { source: "src/a.ts#Outer.Inner", relation: "extends", file: "src/a.ts", name: "BaseClass", line: 10 },
            { source: "src/a.ts", relation: "implements", file: "src/a.ts", name: "IFoo", line: 21 },
        ]);

        const leaf = mkNode("call_expression");
        const fn = mkNode("method_declaration", { namedChildren: [leaf] });
        let calls = 0;
        const ctx = { fnBindingsCache: new WeakMap() };
        const collectFn = () => {
            calls += 1;
            return new Map([["x", "Widget"]]);
        };
        const first = resolveBreadthNodeBindings(leaf, ctx, "function_declaration", "method_declaration", collectFn);
        const second = resolveBreadthNodeBindings(leaf, ctx, "function_declaration", "method_declaration", collectFn);
        assert.equal(first, second);
        assert.equal(first.get("x"), "Widget");
        assert.equal(calls, 1);
        assert.equal(resolveBreadthNodeBindings(fn, ctx, "function_declaration", "method_declaration", collectFn), null);
    });
});

describe("src/graph/extract/bindings.js", () => {
    it("exposes R assignment sets and extracts Go pointer/generic receiver info", () => {
        assert.ok(R_ASSIGN_OPS.has("<-"));
        assert.ok(R_RIGHT_ASSIGN_OPS.has("->"));

        const typeId = mkNode("type_identifier", { text: "Worker" });
        const genericType = mkNode("generic_type", { fields: { type: typeId } });
        const ptrType = mkNode("pointer_type", { namedChildren: [genericType] });
        const paramName = mkNode("identifier", { text: "w" });
        const paramDecl = mkNode("parameter_declaration", { fields: { name: paramName, type: ptrType } });
        const recvList = mkNode("parameter_list", { namedChildren: [paramDecl] });
        const methodDecl = mkNode("method_declaration", { fields: { receiver: recvList } });

        assert.equal(goReceiverVarOf(methodDecl), "w");
        assert.equal(goReceiverTypeOf(methodDecl), "Worker");
    });

    it("resolves PHP closure names from LHS variable assignments or falls back to {closure}", () => {
        const rhs = mkNode("anonymous_function", { id: 901 });
        const lhs = mkNode("variable_name", { text: "$handler" });
        mkNode("assignment_expression", { fields: { left: lhs, right: rhs } });
        assert.equal(phpClosureName(rhs), "handler");

        const standalone = mkNode("anonymous_function", { id: 902 });
        assert.equal(phpClosureName(standalone), "{closure}");
    });

    it("collects bindings and resolves receiver types, chains, and factories", () => {
        const emptyRoot = mkNode("program");
        const bindings = collectBindings(emptyRoot, "typescript");
        bindings.set("Service", "self.repo", "Repo");
        bindings.set("", "Repo.store", "Store");
        bindings.set("Service.run", "client", "ApiClient");
        bindings.setFactory("Service.run", "self.loader", { callee: "makeLoader" });
        bindings.setFactory("Service.run", "conn", { callee: "openConn" });

        const ctx = {
            lang: "typescript",
            scope: ["Service", "run"],
            enclosingClass: "Service",
            rSuperClass: "BaseService",
            bindings,
        };
        assert.equal(resolveRecvType("this", ctx), "Service");
        assert.equal(resolveRecvType("super", ctx), "BaseService");
        assert.equal(resolveRecvType("client", ctx), "ApiClient");
        assert.equal(resolveRecvType("this.repo", ctx), "Repo");
        assert.equal(resolveRecvType("this.repo.store", ctx), "Store");
        assert.deepEqual(resolveRecvFactory("this.loader", ctx), { callee: "makeLoader" });
        assert.deepEqual(resolveRecvFactory("conn", ctx), { callee: "openConn" });
        assert.equal(resolveRecvFactory("this", ctx), undefined);

        const goCtx = { lang: "go", scope: ["Worker.Run"], enclosingClass: "Worker", goReceiverVar: "w", bindings };
        assert.equal(resolveRecvType("w", goCtx), "Worker");

        const phpCtx = { lang: "php", scope: [], enclosingClass: null, bindings };
        assert.equal(resolveRecvType("AuthFacade", phpCtx), "AuthFacade");
    });
});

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
                arguments: mkNode("arguments", { namedChildren: [innerTable, mkNode("identifier", { text: "MyClass" })] }),
            },
        });
        const freezeCallee = mkNode("dot_index_expression", {
            fields: { table: mkNode("identifier", { text: "table" }), field: mkNode("identifier", { text: "freeze" }) },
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
        assert.deepEqual([...m.entries()], [["a", 10], ["c", 3]]);
    });

    it("normalizes relative paths and checks span coverage in util/spans", () => {
        assert.equal(normalizeRelFile(".\\src\\foo.js"), "src/foo.js");

        const seen = { "src/foo.js": [[1, 10], [20, 30]] };
        assert.equal(isSpanCovered(seen, "./src/foo.js", 1, 10), true);
        assert.equal(isSpanCovered(seen, "src/foo.js", 1, 20), false);
    });
});
});

describe("units: shingle reuse across builds", () => {
test('full builds retain the same similarity hashes across artifact and source size boundaries', async (t) => {
    const source = `export function subtotal(entries, rate) {
        let amount = 0;
        for (const entry of entries) {
            if (entry.valid) amount += entry.price * entry.quantity;
        }
        return Math.max(0, Math.round(amount * rate) - 10);
    }\n`;
    let expected;
    for (const manifest of [false, true]) {
        const repo = mkdtempSync(join(tmpdir(), 'plexer-shingles-'));
        const dir = contextDirFor(repo);
        t.after(() => {
            closeSqliteStores(dir);
            rmSync(repo, { recursive: true, force: true });
        });
        if (manifest) writeFileSync(join(repo, 'package.json'), '{"name":"ledger","main":"small.js"}');
        writeFileSync(join(repo, 'small.js'), source);
        writeFileSync(join(repo, 'large.js'), source + '//' + 'x'.repeat(260_000));
        await buildGraph(repo, { graphOnly: true });
        const { db } = openSqliteStore(dir);
        const rows = db.prepare('SELECT file, shingle_hashes_blob AS hashes FROM ast_shingles ORDER BY file').all();
        assert.deepEqual(rows.map((r) => r.file), ['large.js', 'small.js']);
        expected ??= rows[0].hashes;
        assert.ok(expected.length);
        for (const row of rows) assert.deepEqual(row.hashes, expected);
    }
});
});
