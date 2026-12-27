import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { CODE_MODE_TOOLS, TOOLS, callTool } from "../../src/mcp/tools.js";

describe("Code-mode MCP (--code-mode) and folded plexer_read", () => {
    it("reduces MCP schema prefix by >=65% in --code-mode while keeping the standard TOOLS <=5.2KB", () => {
        const stdBytes = Buffer.byteLength(JSON.stringify(TOOLS), "utf8");
        const cmBytes = Buffer.byteLength(JSON.stringify(CODE_MODE_TOOLS), "utf8");
        assert.equal(TOOLS.length, 8);
        assert.ok(stdBytes <= 5200);
        assert.equal(CODE_MODE_TOOLS.length, 2);
        assert.ok(cmBytes <= stdBytes * 0.35, `Expected >=65% schema reduction: ${cmBytes} vs ${stdBytes}`);
    });

    it("executes plexer_read(fold:true), plexer_batch multi-op, and AST-guarded plexer_edit via MCP", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-cm-mcp-"));
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({ name: "cm-demo", scripts: { test: "node --test" } }),
            );
            const lines = [];
            for (let i = 1; i <= 12; i++) {
                lines.push(
                    `export function sibling_${i}(n) {\n  const a = n + 1;\n  const b = a + 2;\n  const c = b + 3;\n  const d = c + 4;\n  return d;\n}\n`,
                );
            }
            lines.push("export function computeRate(x) {\n  return x * 3;\n}\n");
            writeFileSync(join(repo, "src", "rates.js"), lines.join("\n"), "utf8");
            writeFileSync(
                join(repo, "src", "use.js"),
                'import { computeRate } from "./rates.js";\nexport const out = computeRate(5);\n',
                "utf8",
            );
            await buildGraph(repo, { force: true });

            // 1. Folded plexer_read
            const folded = await callTool(
                repo,
                "plexer_read",
                { spans: ["src/rates.js:computeRate"], fold: true },
                undefined,
                {},
            );
            assert.equal(folded.isError, false);
            assert.match(folded.text, /AST-folded/);
            assert.match(folded.text, /return x \* 3;/);
            assert.match(folded.text, /\[folded/);

            // 2. plexer_batch collapses map + view + callers into 1 tool call
            const batch = await callTool(
                repo,
                "plexer_batch",
                {
                    ops: [
                        { op: "map" },
                        { op: "view", spans: ["src/rates.js:computeRate"] },
                        { op: "callers", symbol: "computeRate" },
                    ],
                },
                undefined,
                {},
            );
            assert.equal(batch.isError, false);
            assert.match(batch.text, /commands: test=`npm test`/);
            assert.match(batch.text, /AST-folded/);
            assert.match(batch.text, /use\.js/);

            // 3. plexer_edit patch + AST syntax rejection + rename
            const badPatch = await callTool(
                repo,
                "plexer_edit",
                {
                    action: "patch",
                    target: "src/rates.js:computeRate",
                    body: "export function computeRate(x) { return (((x; }",
                },
                undefined,
                {},
            );
            assert.equal(badPatch.isError, true);
            assert.match(badPatch.text, /AST syntax guard/);

            const rename = await callTool(
                repo,
                "plexer_edit",
                {
                    action: "rename",
                    old_name: "computeRate",
                    new_name: "evaluateRate",
                },
                undefined,
                {},
            );
            assert.equal(rename.isError, false);
            assert.match(readFileSync(join(repo, "src", "use.js"), "utf8"), /evaluateRate\(5\)/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
