import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    DEFAULT_PARSE_TIMEOUT_MS,
    formatParseTimeoutWarning,
    parseTreeWithTimeout,
    resolveParseTimeoutMs,
} from "../src/graph/parse-timeout.js";
import { normalizeLuauForParse } from "../src/graph/luau/normalize.js";
import { extractGeneric, warmGenericGrammars } from "../src/graph/generic.js";
import { buildGraph } from "../src/graph/build.js";

describe("parse-timeout guard", () => {
    it("resolves PLEXER_PARSE_TIMEOUT_MS defaults, overrides, and disable flags", () => {
        assert.equal(resolveParseTimeoutMs({}), DEFAULT_PARSE_TIMEOUT_MS);
        assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "" }), DEFAULT_PARSE_TIMEOUT_MS);
        assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "250" }), 250);
        assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "0" }), 0);
        assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "off" }), 0);
        assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "false" }), 0);
        assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "not-a-number" }), DEFAULT_PARSE_TIMEOUT_MS);
        assert.equal(resolveParseTimeoutMs({ PLEXER_PARSE_TIMEOUT_MS: "-5" }), DEFAULT_PARSE_TIMEOUT_MS);
    });

    it("cancels slow parse via progressCallback and calls parser.reset()", () => {
        let resetCalled = false;
        let deleted = false;
        const fakeParser = {
            parse(_readChunk, _oldTree, opts) {
                // Spin past the 1ms deadline and invoke progressCallback like web-tree-sitter does
                const start = Date.now();
                while (Date.now() - start < 5) { /* burn > 1ms */ }
                const cancel = opts?.progressCallback?.({ currentOffset: 128 });
                assert.equal(cancel, true);
                return { delete() { deleted = true; } };
            },
            reset() {
                resetCalled = true;
            },
        };
        const res = parseTreeWithTimeout(fakeParser, "source", 16384, 1);
        assert.equal(res.timedOut, true);
        assert.equal(res.tree, null);
        assert.equal(res.timeoutMs, 1);
        assert.equal(resetCalled, true);
        assert.equal(deleted, true);
    });

    it("degrades timed-out files to file nodes with non-fatal warnings while keeping sibling files intact", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-parse-timeout-"));
        const prevTimeout = process.env.PLEXER_PARSE_TIMEOUT_MS;
        const prevWorkers = process.env.PLEXER_NO_WORKERS;
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            // Construct a deeply malformed expression that triggers slow GLR error recovery in tree-sitter
            const pathological = Array.from({ length: 1200 }, (_, i) =>
                `type Bad${i} = (${"(".repeat(12)}a${i} | b${i}`
            ).join("\n");
            writeFileSync(join(tmp, "src", "bad.luau"), pathological);
            writeFileSync(
                join(tmp, "src", "good.luau"),
                "local M = {}\nfunction M.hello(name: string): string\n    return name\nend\nreturn M\n",
            );
            process.env.PLEXER_PARSE_TIMEOUT_MS = "1";
            process.env.PLEXER_NO_WORKERS = "1";
            const res = await buildGraph(tmp, { reuse: false });
            assert.ok(
                res.errors.some((e) => e.includes("src/bad.luau") && e.includes("parse timed out")),
                `expected timeout warning in errors, got: ${JSON.stringify(res.errors)}`,
            );
            // Both files remain indexed (bad.luau as file node, good.luau with its symbol)
            assert.equal(res.files, 2);
            assert.ok(res.nodes >= 2, `expected at least file nodes, got ${res.nodes}`);
            assert.equal(
                formatParseTimeoutWarning("src/bad.luau", 1),
                "src/bad.luau: parse timed out after 1ms (degraded to file node)",
            );
        }
        finally {
            if (prevTimeout === undefined) delete process.env.PLEXER_PARSE_TIMEOUT_MS;
            else process.env.PLEXER_PARSE_TIMEOUT_MS = prevTimeout;
            if (prevWorkers === undefined) delete process.env.PLEXER_NO_WORKERS;
            else process.env.PLEXER_NO_WORKERS = prevWorkers;
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});

describe("Luau .d.luau ambient declaration normalization", () => {
    it("normalizes declare extern type, declare class, and nested-paren declare function with exact line preservation", async () => {
        await warmGenericGrammars(["luau"]);
        const src = [
            "type ContentId = string",
            "declare extern type EnumItem with",
            "    Name: string",
            "    Value: number",
            "    @deprecated",
            "    function IsA(self, enumName: string): boolean",
            "end",
            "declare extern type EnumAccessModifierType extends EnumItem with end",
            "declare class LegacyPart extends Instance",
            "    Anchored: boolean",
            "    function Destroy(self): ()",
            "end",
            "declare function warn(...: any)",
            "declare function spawn(callback: (dt: number, gt: number) -> ())",
            "declare workspace: LegacyPart",
        ].join("\n");

        const norm = normalizeLuauForParse(src);
        assert.equal(norm.split("\n").length, src.split("\n").length, "line count must stay exact");

        const res = extractGeneric("types/globalTypes.d.luau", src, "luau", null);
        assert.equal(res.warning, undefined);
        const byName = new Map(res.nodes.map((n) => [n.name, n]));
        assert.equal(byName.get("EnumItem")?.kind, "type");
        assert.equal(byName.get("EnumItem")?.span, "L2-L7");
        assert.equal(byName.get("EnumAccessModifierType")?.kind, "type");
        assert.equal(byName.get("EnumAccessModifierType")?.span, "L8-L8");
        assert.equal(byName.get("LegacyPart")?.kind, "type");
        assert.equal(byName.get("LegacyPart")?.span, "L9-L12");
        assert.equal(byName.get("warn")?.kind, "function");
        assert.equal(byName.get("warn")?.span, "L13-L13");
        assert.equal(byName.get("spawn")?.kind, "function");
        assert.equal(byName.get("spawn")?.span, "L14-L14");
    });

    it("parses large multi-hundred-block .d.luau files linearly without timing out", async () => {
        await warmGenericGrammars(["luau"]);
        const blocks = [];
        for (let i = 0; i < 400; i++) {
            blocks.push(
                `declare extern type EnumKind${i} extends EnumItem with end`,
                `declare extern type EnumKind${i}_INTERNAL extends Enum with`,
                `\tValueA: EnumKind${i}`,
                `\t@[deprecated {use = "EnumKind${i}.ValueA"}]`,
                `\tfunction GetEnumItems(self): { EnumKind${i} }`,
                `end`,
            );
        }
        const src = blocks.join("\n");
        const t0 = Date.now();
        const res = extractGeneric("types/large.d.luau", src, "luau", null);
        const dt = Date.now() - t0;
        assert.equal(res.warning, undefined);
        assert.ok(dt < 2000, `expected linear parse <2000ms, took ${dt}ms`);
        assert.ok(res.nodes.length >= 800, `expected >=800 type nodes, got ${res.nodes.length}`);
    });
});
