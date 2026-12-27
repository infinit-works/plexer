import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir, withEnv } from "../helpers/surface-helpers.js";
import { buildGraph } from "../../src/graph/build.js";
import { callTool } from "../../src/mcp/tools.js";

describe("MCP security regressions (CD-007)", () => {
    it("denies untrusted args.dir when startup root and MCP roots are empty unless PLEXER_MCP_TRUST_INDEXED=1 (CD-007)", async (t) => {
        const repo = makeTempDir(t, "plexer-mcp-untrusted-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(
            join(repo, "src", "secret.js"),
            'export function secretToken() { return "SECRET_CANARY_42"; }\n',
            "utf8",
        );
        await buildGraph(repo, { force: true });

        await withEnv({ PLEXER_MCP_TRUST_INDEXED: undefined }, async () => {
            const denied = await callTool("/", "plexer_explore", { query: "secretToken", dir: repo }, undefined, {
                roots: [],
            });
            assert.equal(denied.isError, true, "must deny untrusted indexed dir when roots are empty");
            assert.doesNotMatch(denied.text, /SECRET_CANARY_42/);
        });

        await withEnv({ PLEXER_MCP_TRUST_INDEXED: "1" }, async () => {
            const allowed = await callTool("/", "plexer_explore", { query: "secretToken", dir: repo }, undefined, {
                roots: [],
            });
            assert.notEqual(
                allowed.isError,
                true,
                "explicit PLEXER_MCP_TRUST_INDEXED=1 opt-in must permit indexed repo",
            );
            assert.match(allowed.text, /secretToken/);
        });
    });
});
