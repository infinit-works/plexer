import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { findBreaks, whenReady } from "../../src/blast/breaks.js";
import { isLuauFalseGoneUse, isLuauLocalOrShadowedUse, isLuauModuleTableExport } from "../../src/blast/luau-guards.js";
import { buildGraph } from "../../src/graph/build.js";
import { closeSqliteStores } from "../../src/storage/sqlite-store.js";

function makeTmpRepo(files) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-w6a-luau-stop-"));
    for (const [rel, text] of Object.entries(files)) {
        const abs = join(dir, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, text, "utf8");
    }
    return dir;
}

describe("Wave 6A Track 1A: Luau Stop contract-check FP guards", () => {
    it("does not report 1-letter test-local helpers (s()) as gone when editing module exports", async () => {
        const beforeInit = [
            "local function signal(initial: number)",
            "    local value = initial",
            "    return function()",
            "        return value",
            "    end",
            "end",
            "local function s(v: number)",
            "    return v",
            "end",
            "local Pulse = table.freeze({",
            "    signal = signal,",
            "    s = s,",
            "})",
            "return Pulse",
            "",
        ].join("\n");
        const afterInit = [
            "local function signal(initial: number)",
            "    local value = initial",
            "    return function()",
            "        return value",
            "    end",
            "end",
            "local Pulse = table.freeze({",
            "    signal = signal,",
            "})",
            "return Pulse",
            "",
        ].join("\n");
        const specText = [
            'local Pulse = require("../src/init")',
            "local function runSpec()",
            "    local s = Pulse.signal(1)",
            "    assert(s() == 1)",
            "    local helper = function()",
            "        return s()",
            "    end",
            "    return helper()",
            "end",
            "return runSpec",
            "",
        ].join("\n");

        assert.equal(isLuauLocalOrShadowedUse("tests/spec.luau", specText, 4, "s"), true);
        assert.equal(isLuauLocalOrShadowedUse("tests/spec.luau", specText, 6, "s"), true);

        const repo = makeTmpRepo({ "src/init.luau": beforeInit, "tests/spec.luau": specText });
        try {
            await buildGraph(repo, { force: true, quiet: true });
            await whenReady([{ root: repo, file: "src/init.luau" }], () => {
                const breaks = findBreaks(repo, "src/init.luau", beforeInit, afterInit);
                const falseHit = breaks.find((b) => b.symbol === "s");
                assert.equal(
                    falseHit,
                    undefined,
                    `test-local s() must not trigger Stop break: ${JSON.stringify(breaks)}`,
                );
            });
        } finally {
            closeSqliteStores();
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("does not report still-exported module table methods (Pulse.read) as gone after internal refactor", async () => {
        const graphMod = [
            "local Graph = {}",
            "function Graph.read(node)",
            "    return node.value",
            "end",
            "return Graph",
            "",
        ].join("\n");
        const beforeInit = [
            'local Graph = require("./graph")',
            "local function read(node)",
            "    return Graph.read(node)",
            "end",
            "local Pulse = table.freeze({",
            "    read = read,",
            "})",
            "return Pulse",
            "",
        ].join("\n");
        const afterInit = [
            'local Graph = require("./graph")',
            "local read = Graph.read",
            "local Pulse = table.freeze({",
            "    read = read,",
            "})",
            "return Pulse",
            "",
        ].join("\n");
        const specText = [
            'local Pulse = require("../src/init")',
            "local function checkRead(node)",
            "    return Pulse.read(node)",
            "end",
            "return checkRead",
            "",
        ].join("\n");

        assert.equal(isLuauModuleTableExport(afterInit, "read"), true);
        assert.equal(
            isLuauModuleTableExport("local Pulse = {}\nPulse.read = Graph.read\nreturn Pulse\n", "read"),
            true,
        );
        assert.equal(isLuauModuleTableExport("return table.freeze({ read = Graph.read })\n", "read"), true);
        assert.equal(
            isLuauModuleTableExport(
                "return table.freeze({\n    read = Graph.read,\n    helper = function()\n        return 1\n    end,\n})\n",
                "read",
            ),
            true,
        );
        assert.equal(
            isLuauModuleTableExport("local Pulse = { read = read }\nPulse.read = nil\nreturn Pulse\n", "read"),
            false,
        );
        assert.equal(
            isLuauModuleTableExport("local Pulse = table.freeze({ inner = { read = 1 } })\nreturn Pulse\n", "read"),
            false,
        );

        const repo = makeTmpRepo({
            "src/graph.luau": graphMod,
            "src/init.luau": beforeInit,
            "tests/spec.luau": specText,
        });
        try {
            await buildGraph(repo, { force: true, quiet: true });
            await whenReady([{ root: repo, file: "src/init.luau" }], () => {
                const breaks = findBreaks(repo, "src/init.luau", beforeInit, afterInit);
                const falseRead = breaks.find((b) => b.symbol === "read");
                assert.equal(
                    falseRead,
                    undefined,
                    `still-exported Pulse.read must not trigger Stop break: ${JSON.stringify(breaks)}`,
                );
            });
        } finally {
            closeSqliteStores();
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("still blocks Stop when a real Luau module export is removed, hidden, or nilled", async () => {
        const beforeInit = [
            "local function read(node)",
            "    return node.value",
            "end",
            "local function obsolete(node)",
            "    return node.old",
            "end",
            "local Pulse = table.freeze({",
            "    read = read,",
            "    obsolete = obsolete,",
            "})",
            "return Pulse",
            "",
        ].join("\n");
        const afterInit = [
            "local function read(node)",
            "    return node.value",
            "end",
            "local Pulse = table.freeze({",
            "    read = read,",
            "})",
            "return Pulse",
            "",
        ].join("\n");
        const specText = [
            'local Pulse = require("../src/init")',
            "local obsolete = Pulse.obsolete",
            "local function check(node)",
            "    local a = Pulse.obsolete(node)",
            "    local b = obsolete(node)",
            "    return a, b",
            "end",
            "return check",
            "",
        ].join("\n");

        assert.equal(isLuauModuleTableExport(afterInit, "obsolete"), false);
        assert.equal(isLuauLocalOrShadowedUse("tests/spec.luau", specText, 4, "obsolete"), false);
        assert.equal(isLuauLocalOrShadowedUse("tests/spec.luau", specText, 5, "obsolete"), false);

        const repo = makeTmpRepo({ "src/init.luau": beforeInit, "tests/spec.luau": specText });
        try {
            await buildGraph(repo, { force: true, quiet: true });
            await whenReady([{ root: repo, file: "src/init.luau" }], () => {
                const breaks = findBreaks(repo, "src/init.luau", beforeInit, afterInit);
                assert.ok(
                    breaks.some(
                        (b) =>
                            b.symbol === "obsolete" &&
                            /gone|private/i.test(b.reason) &&
                            b.callers?.some((c) => c.line === 4) &&
                            b.callers?.some((c) => c.line === 5),
                    ),
                    `real removed export must still be caught: ${JSON.stringify(breaks)}`,
                );
            });
        } finally {
            closeSqliteStores();
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("never suppresses real Luau breaks for nested holders, inner shadowing, later/typed params, or bracket aliases", () => {
        // 1. Nested holder (M.Sub.read) must not be masked by top-level M.read
        const topLevelM = "local M = table.freeze({ read = read, Sub = {} })\nreturn M\n";
        assert.equal(isLuauModuleTableExport(topLevelM, "read", "M"), true);
        assert.equal(isLuauModuleTableExport(topLevelM, "read", "Sub"), false);
        assert.equal(
            isLuauFalseGoneUse({
                afterText: topLevelM,
                callerFile: "tests/spec.luau",
                callerText: "M.Sub.read()\n",
                line: 1,
                name: "read",
                holder: "Sub",
            }),
            false,
        );

        // 2. Inner-scope `local M = { read = ... }` and module-scope redeclaration must not mask real deletion
        const innerShadow = [
            "local M = { write = write }",
            "local function helper()",
            "    local M = { read = function() return 1 end }",
            "    return M",
            "end",
            "return M",
            "",
        ].join("\n");
        assert.equal(isLuauModuleTableExport(innerShadow, "read", "M"), false);

        const redeclared = ["local M = { read = read }", "local M = { write = write }", "return M", ""].join("\n");
        assert.equal(isLuauModuleTableExport(redeclared, "read", "M"), false);

        // 3. Later parameter declaration and parameter type annotations must not mask real deleted calls
        const laterParamCaller = [
            'local M = require("../src/init")',
            "deletedGlobal()",
            "local function second(deletedGlobal)",
            "    return deletedGlobal",
            "end",
            "",
        ].join("\n");
        assert.equal(isLuauLocalOrShadowedUse("tests/spec.luau", laterParamCaller, 2, "deletedGlobal"), false);

        const typeAnnotCaller = [
            "local function render(cb: (DeletedType) -> number)",
            "    return DeletedType()",
            "end",
            "",
        ].join("\n");
        assert.equal(isLuauLocalOrShadowedUse("tests/spec.luau", typeAnnotCaller, 2, "DeletedType"), false);

        // 4. Bracket property import aliases (`M["foo"]` / `M['foo']`) must not suppress real deletion
        const bracketAliasDq = ['local M = require("../src/init")', 'local foo = M["foo"]', "foo()", ""].join("\n");
        const bracketAliasSq = ['local M = require("../src/init")', "local foo = M['foo']", "foo()", ""].join("\n");
        assert.equal(isLuauLocalOrShadowedUse("tests/spec.luau", bracketAliasDq, 3, "foo"), false);
        assert.equal(isLuauLocalOrShadowedUse("tests/spec.luau", bracketAliasSq, 3, "foo"), false);
    });
});
