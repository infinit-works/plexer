import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { buildGraph } from "../../src/graph/build.js";
import { callTool, CODE_MODE_TOOLS, TOOLS } from "../../src/mcp/tools.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";
import { captureRunCli } from "../helpers/cli.js";

describe("names of older versions", () => {
    let repo;
    before(async () => {
        repo = mkdtempSync(join(tmpdir(), "plexer-replaced-"));
        writeFileSync(
            join(repo, "package.json"),
            JSON.stringify({
                name: "x",
                type: "module",
                scripts: { test: "node --test", build: "tsc", lint: "eslint ." },
            }),
        );
        writeFileSync(join(repo, "tax.js"), "export function computeTax(amount) {\n    return amount * 0.2;\n}\n");
        await buildGraph(repo);
    });
    after(() => {
        closeSqliteStores();
        rmSync(repo, { recursive: true, force: true });
    });

    for (const [name, instead] of [
        ["ask", "explore"],
        ["pack", "explore"],
        ["trace", "explore"],
        ["dossier", "map"],
        ["outline", "read --skeleton"],
        ["symbols", "read --skeleton"],
    ]) {
        it(`plexer ${name} names its replacement`, async () => {
            const { exitCode, stdout, stderr } = await captureRunCli([name, "computeTax"], repo);
            assert.equal(exitCode, 1);
            assert.equal(stdout, "");
            assert.equal(stderr.trim().split("\n").length, 1);
            assert.ok(stderr.includes(`plexer ${instead}`), stderr);
        });
    }

    it("plexer skeleton aliases transparently to read --skeleton", async () => {
        const { exitCode, stdout, stderr } = await captureRunCli(["skeleton", "tax.js"], repo);
        assert.equal(exitCode, 0, stderr);
        assert.match(stdout, /computeTax/);
        assert.doesNotMatch(stdout, /amount \* 0\.2/);
    });

    it("answers the other commands of a batch", async () => {
        const { exitCode, stdout, stderr } = await captureRunCli(["batch", "ask tax rate ;; read tax.js:L1-L1"], repo);
        assert.equal(exitCode, 1);
        assert.match(stderr, /plexer explore/);
        assert.match(stdout, /computeTax/);
    });

    it("names the replacement of MCP tools and batch operations", async () => {
        for (const [name, instead] of [
            ["plexer_find_code", "plexer_explore"],
            ["plexer_file_api", "plexer_read"],
        ]) {
            assert.equal(
                [...TOOLS, ...CODE_MODE_TOOLS].some((tool) => tool.name === name),
                false,
            );
            const { text, isError } = await callTool(repo, name, { query: "tax" });
            assert.ok(isError && text.includes(instead), text);
        }
        const { text } = await callTool(repo, "plexer_batch", {
            ops: [{ op: "ask", query: "tax" }, { op: "dossier" }, { op: "read", spans: "tax.js:L1-L1" }],
        });
        assert.match(text, /op "explore"[\s\S]*op "map"[\s\S]*computeTax/);
    });

    it("MCP read gives signatures only", async () => {
        const { text, isError } = await callTool(repo, "plexer_read", { spans: "tax.js", skeleton: true });
        assert.equal(isError, false);
        assert.match(text, /computeTax/);
        assert.doesNotMatch(text, /amount \* 0\.2/);
    });

    it("the map says how to test, build and lint the project", async () => {
        const commands = "commands: test=`npm test` · build=`npm run build` · lint=`npm run lint`";
        assert.ok((await captureRunCli(["map"], repo)).stdout.includes(commands));
        assert.ok((await callTool(repo, "plexer_repo_map", {})).text.includes(commands));
        assert.equal(JSON.parse((await captureRunCli(["map", "--json"], repo)).stdout).commands.lint, "npm run lint");
    });
});
