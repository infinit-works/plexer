import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import {
    BATCH_MCP_OPS,
    CODE_MODE_TOOLS,
    EDIT_MCP_ACTIONS,
    TOOLS,
    callTool,
    isMutatingMcpToolCall,
} from "../../src/mcp/tools.js";

const CLI_BIN = resolve(import.meta.dirname, "..", "..", "bin", "plexer.js");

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

    it("exposes typed op enum on plexer_batch, supports test/exec/diff/diag/fold/skeleton and edit batch/refactor/test", async () => {
        const batchSchema = CODE_MODE_TOOLS.find((t) => t.name === "plexer_batch");
        const itemSchema = batchSchema?.inputSchema?.properties?.ops?.items;
        assert.deepEqual(itemSchema?.required, ["op"]);
        assert.deepEqual(itemSchema?.properties?.op?.enum, BATCH_MCP_OPS);
        for (const op of ["test", "exec", "diff", "diag", "read", "explore"]) {
            assert.ok(itemSchema.properties.op.enum.includes(op), `plexer_batch enum must include ${op}`);
        }
        assert.ok(
            "fold" in itemSchema.properties && "skeleton" in itemSchema.properties && "focus" in itemSchema.properties,
        );

        const editSchema = CODE_MODE_TOOLS.find((t) => t.name === "plexer_edit");
        assert.deepEqual(editSchema?.inputSchema?.properties?.action?.enum, EDIT_MCP_ACTIONS);
        assert.ok(editSchema.inputSchema.properties.action.enum.includes("refactor"));
        assert.ok("edits" in editSchema.inputSchema.properties && "test" in editSchema.inputSchema.properties);

        // Mutating vs read-only classification for server parallel dispatch
        assert.equal(isMutatingMcpToolCall("plexer_explore", { query: "x" }), false);
        assert.equal(isMutatingMcpToolCall("plexer_batch", { ops: [{ op: "read", spans: ["a.js"] }] }), false);
        assert.equal(isMutatingMcpToolCall("plexer_batch", { ops: [{ op: "test" }] }), true);
        assert.equal(isMutatingMcpToolCall("plexer_batch", { ops: [{ op: "exec", cmd: "echo 1" }] }), true);
        assert.equal(isMutatingMcpToolCall("plexer_edit", { action: "patch" }), true);

        const repo = mkdtempSync(join(tmpdir(), "plexer-cm-ops-"));
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            writeFileSync(
                join(repo, "package.json"),
                JSON.stringify({ name: "ops-demo", type: "module", scripts: { test: "node --test" } }),
                "utf8",
            );
            const helpers = Array.from(
                { length: 10 },
                (_, i) =>
                    `export function h${i}(v) {\n  const a = v + ${i};\n  const b = a + 1;\n  const c = b + 2;\n  return c;\n}\n`,
            ).join("\n");
            writeFileSync(
                join(repo, "src", "math.js"),
                `${helpers}\nexport function calc(a, b) {\n  return a + b;\n}\n`,
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "caller.js"),
                'import { calc } from "./math.js";\nexport function runCalc() { return calc(2, 3); }\n',
                "utf8",
            );
            writeFileSync(
                join(repo, "test", "math.test.js"),
                'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { runCalc } from "../src/caller.js";\ntest("calc works", () => { assert.equal(runCalc(), 5); });\n',
                "utf8",
            );
            execFileSync("git", ["init", "-q"], { cwd: repo });
            execFileSync("git", ["config", "user.email", "t@t.invalid"], { cwd: repo });
            execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
            execFileSync("git", ["add", "."], { cwd: repo });
            execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: repo });
            await buildGraph(repo, { force: true });

            // Batch with fold+focus, skeleton, diff, diag, test, exec
            const batch = await callTool(
                repo,
                "plexer_batch",
                {
                    ops: [
                        { op: "read", spans: ["src/math.js"], fold: true, focus: ["calc"] },
                        { op: "read", spans: ["src/caller.js"], skeleton: true },
                        { op: "diff" },
                        { op: "diag" },
                        { op: "test", targets: ["test/math.test.js"] },
                        { op: "exec", cmd: `${process.execPath} -e "console.log('mcp-exec-ok')"` },
                    ],
                },
                undefined,
                {},
            );
            assert.equal(batch.isError, false, batch.text);
            assert.match(batch.text, /AST-folded focus=\[calc\]/);
            assert.match(batch.text, /# src\/caller\.js: 1 signature/);
            assert.match(batch.text, /\[plexer test\] PASS: OK 1\/1 tests passed/);
            assert.match(batch.text, /mcp-exec-ok/);
            assert.doesNotMatch(batch.text, /Graph freshness unverified/);

            // Multi-file atomic edits[] + test:true via plexer_edit
            const multiEdit = await callTool(
                repo,
                "plexer_edit",
                {
                    action: "patch",
                    edits: [
                        {
                            target: "src/math.js:calc",
                            body: "export function calc(a, b) {\n  return Number(a) + Number(b);\n}",
                        },
                        { target: "src/caller.js:runCalc", body: "export function runCalc() { return calc(2, 3); }" },
                    ],
                    test: true,
                },
                undefined,
                {},
            );
            assert.equal(multiEdit.isError, false, multiEdit.text);
            assert.match(multiEdit.text, /patched 2 files atomically/);
            assert.match(multiEdit.text, /\[plexer test\] PASS/);

            // Refactor change-signature via plexer_edit
            const refEdit = await callTool(
                repo,
                "plexer_edit",
                {
                    action: "refactor",
                    op: "change-signature",
                    target: "src/math.js:calc",
                    options: { addParam: "scale = 1", passArg: "1" },
                    dry_run: true,
                },
                undefined,
                {},
            );
            assert.equal(refEdit.isError, false, refEdit.text);
            assert.match(refEdit.text, /scale = 1/);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("dispatches read-only MCP calls in parallel while serializing mutating edits across stdio", async () => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-mcp-par-"));
        try {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "src", "val.js"), "export function getVal() { return 1; }\n", "utf8");
            await buildGraph(repo, { force: true });

            const child = spawn(process.execPath, [CLI_BIN, "mcp"], {
                cwd: repo,
                stdio: ["pipe", "pipe", "pipe"],
                env: { ...process.env, PLEXER_NO_DAEMON: "1" },
            });
            const pending = new Map();
            const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
            rl.on("line", (line) => {
                const msg = JSON.parse(line);
                if (msg.id !== undefined && pending.has(msg.id)) {
                    const { resolve: res } = pending.get(msg.id);
                    pending.delete(msg.id);
                    res(msg);
                }
            });
            const req = (id, method, params) =>
                new Promise((res) => {
                    pending.set(id, { resolve: res });
                    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
                });
            try {
                await req(1, "initialize", { protocolVersion: "2024-11-05" });
                // Pipeline two concurrent read-only calls, then a mutating patch, then a read after the patch
                const pRead1 = req(2, "tools/call", {
                    name: "plexer_batch",
                    arguments: { ops: [{ op: "read", spans: ["src/val.js:L1-L1"], full: true }] },
                });
                const pRead2 = req(3, "tools/call", {
                    name: "plexer_batch",
                    arguments: { ops: [{ op: "map" }] },
                });
                const pEdit = req(4, "tools/call", {
                    name: "plexer_edit",
                    arguments: {
                        action: "patch",
                        target: "src/val.js:getVal",
                        body: "export function getVal() { return 99; }",
                    },
                });
                const pReadAfter = req(5, "tools/call", {
                    name: "plexer_batch",
                    arguments: { ops: [{ op: "read", spans: ["src/val.js:L1-L1"], full: true }] },
                });
                const [r1, r2, e1, rAfter] = await Promise.all([pRead1, pRead2, pEdit, pReadAfter]);
                assert.match(r1.result.content[0].text, /return 1;/);
                assert.match(r2.result.content[0].text, /src\//);
                assert.equal(e1.result.isError, false, e1.result.content[0].text);
                assert.match(rAfter.result.content[0].text, /return 99;/);
            } finally {
                rl.close();
                child.stdin.end();
                await new Promise((res) => child.once("exit", res));
            }
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });
});
