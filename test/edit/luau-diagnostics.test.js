import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDiagnostics } from "../../src/lsp/format.js";
import { createLspPool } from "../../src/lsp/pool.js";
import { resolveBinary } from "../../src/lsp/registry.js";
import { writeFiles } from "../helpers/fixture.js";
import { makeTrackedTempDir } from "../helpers/git-fixture.js";

async function diagnose(t, files) {
    const root = makeTrackedTempDir(t);
    writeFiles(root, files);
    const pool = createLspPool({ maxServers: 1 });
    t.after(() => pool.shutdownAll());
    return pool.runDiagnostics(root, { preferLsp: true, timeoutMs: 10_000 });
}

test("a repository without a language server configuration says so instead of reporting no errors", async (t) => {
    const result = await diagnose(t, { "README.md": "# Notes\n" });
    assert.equal(result.source, "none");
    assert.match(formatDiagnostics(result), /unavailable/);
});

const skip = !resolveBinary("luau-lsp") && "luau-lsp is not installed";
test("a changed field type is reported in files that only see it through an alias", { skip }, async (t) => {
    const consumers = [1, 2, 3].map((i) => `src/consumer${i}.luau`);
    const result = await diagnose(t, {
        ".luaurc": '{ "languageMode": "strict" }\n',
        "src/types.luau": `export type Entry = { id: string, amount: string }
local function makeEntry(id: string): Entry
    return { id = id, amount = "100" }
end
return { makeEntry = makeEntry }
`,
        "src/aliases.luau": `local Types = require("./types")
export type Record = Types.Entry
local function getRecord(id: string): Record
    return Types.makeEntry(id)
end
return { getRecord = getRecord }
`,
        "src/contracts.luau": `export type NumericRecord = { id: string, amount: number }
return {}
`,
        ...Object.fromEntries(
            consumers.map((path) => [
                path,
                `local Aliases = require("./aliases")
local Contracts = require("./contracts")
local record: Contracts.NumericRecord = Aliases.getRecord("a")
return record
`,
            ]),
        ),
    });
    const files = result.diagnostics.filter((d) => d.severity === "error").map((d) => d.file.replaceAll("\\", "/"));
    assert.deepEqual([...new Set(files)].sort(), consumers);
});
