import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseJsonc } from "../../src/util/jsonc.js";

describe("jsonc: parseJsonc", () => {
    it("parses strict JSON unchanged", () => {
        assert.deepEqual(parseJsonc('{"a":1,"b":[true,null,"x"]}'), { a: 1, b: [true, null, "x"] });
        assert.equal(parseJsonc("42"), 42);
    });

    it("strips line and block comments, including multi-line blocks", () => {
        const raw = [
            "// leading comment",
            "{",
            '  "name": "demo", // trailing comment',
            "  /* block */ \"count\": 2,",
            "  /*",
            "   * multi-line",
            "   */",
            '  "nested": { "ok": true }',
            "}",
        ].join("\n");
        assert.deepEqual(parseJsonc(raw), { name: "demo", count: 2, nested: { ok: true } });
    });

    it("keeps comment-like sequences inside strings (URLs, globs, escaped quotes)", () => {
        const raw = `{
            "homepage": "https://example.com/path", // real comment
            "glob": "src/**/*.ts",
            "pattern": "a/*b*/c",
            "quote": "say \\"hi\\" // not a comment",
            "backslash": "C:\\\\dir\\\\" // ends with escaped backslash
        }`;
        assert.deepEqual(parseJsonc(raw), {
            homepage: "https://example.com/path",
            glob: "src/**/*.ts",
            pattern: "a/*b*/c",
            quote: 'say "hi" // not a comment',
            backslash: "C:\\dir\\",
        });
    });

    it("drops trailing commas in objects and arrays, across whitespace and comments", () => {
        assert.deepEqual(parseJsonc('{"a": [1, 2, 3,], "b": {"c": 1,},}'), { a: [1, 2, 3], b: { c: 1 } });
        assert.deepEqual(parseJsonc('[\n  "x",\n  // last item\n]'), ["x"]);
        assert.deepEqual(parseJsonc('{"a": 1,\r\n\t}'), { a: 1 });
    });

    it("does not remove commas that are inside strings", () => {
        assert.deepEqual(parseJsonc('{"csv": "a,b,", "arr": [",",],}'), { csv: "a,b,", arr: [","] });
    });

    it("parses a realistic tsconfig/devcontainer style document", () => {
        const raw = `{
            // Compiler options
            "compilerOptions": {
                "target": "es2022",
                "paths": { "@/*": ["./src/*"], }, /* path aliases */
            },
            "include": ["src/**/*", "test/**/*",],
        }`;
        assert.deepEqual(parseJsonc(raw), {
            compilerOptions: { target: "es2022", paths: { "@/*": ["./src/*"] } },
            include: ["src/**/*", "test/**/*"],
        });
    });

    it("still throws on input that is invalid even after JSONC normalization", () => {
        assert.throws(() => parseJsonc("{ unquoted: 1 }"), SyntaxError);
        assert.throws(() => parseJsonc('{"a": }'), SyntaxError);
        assert.throws(() => parseJsonc(""), SyntaxError);
        assert.throws(() => parseJsonc("// only a comment"), SyntaxError);
    });
});
