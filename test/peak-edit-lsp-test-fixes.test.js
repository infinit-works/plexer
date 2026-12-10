import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { execFileSync } from "node:child_process";

import { executePatchAction, executeRefactorAction, executeRenameAction } from "../src/cli/commands/edit.js";
import { applyPlexerRename } from "../src/edit/rename.js";
import { runStructuralRefactor } from "../src/edit/refactor.js";
import { applyMultiFilePatch } from "../src/edit/patch.js";
import { moveFileOrDir } from "../src/edit/move.js";
import { buildGraph } from "../src/graph/build.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { detectTestRunner, runImpactTests } from "../src/test-runner/impact-test.js";
import { createLspPool } from "../src/lsp/pool.js";
import { filterDeltaDiagnostics, formatDiagnostics } from "../src/lsp/format.js";
import { detectRepoLspTargets } from "../src/lsp/registry.js";
import { resolveSymbolIdentifierPos } from "../src/lsp/fuse.js";
import { createHeadTailCapture, spawnCaptured } from "../src/exec/run.js";
import { compressCommandOutput, shouldAutoCompressCommand } from "../src/exec/compress.js";

function withTempDir(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    return Promise.resolve()
        .then(() => fn(dir))
        .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function writeFiles(root, files) {
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
}

function initGitRepo(root) {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
}

describe("Phase 2A — Rename Fixes (src/edit/rename.js)", () => {
    it("keepLspVerifiedRanges uses startIndex, preserves shorthand replacement metadata, and restores LSP-verified member sites", async () => {
        await withTempDir("plexer-rename-lsp-", async (repo) => {
            writeFiles(repo, {
                "src/a.js": [
                    "export function oldFn(x) { return x + 1; }",
                    "export function wrap() {",
                    "    const obj = { oldFn };",
                    "    return obj.oldFn(2);",
                    "}",
                    "",
                ].join("\n"),
            });
            const ctxDir = join(repo, ".ctx");
            await buildGraph(repo, { contextDir: ctxDir });
            const graph = loadGraphCached(ctxDir);
            const mockPool = {
                async ensureWarmAsync() { return {}; },
                async queryTypeEdges() {
                    return {
                        langId: "typescript",
                        // Line 4 has `obj.oldFn(2)` which filterPropertyRanges skips as property access
                        references: [{ file: "src/a.js", line: 4, col: 15 }],
                        implementations: [],
                    };
                },
            };
            const res = await applyPlexerRename(repo, "src/a.js:oldFn", "newFn", {
                contextDir: ctxDir,
                graph,
                lspPool: mockPool,
                lsp: true,
                noRefresh: true,
            });
            assert.equal(res.ok, true, res.error);
            const after = readFileSync(join(repo, "src/a.js"), "utf8");
            assert.match(after, /export function newFn\(x\)/);
            // Shorthand property preserved as `{ oldFn: newFn }`
            assert.match(after, /const obj = \{ oldFn: newFn \};/);
            // LSP-verified member occurrence on line 4 restored and renamed
            assert.match(after, /return obj\.newFn\(2\);/);
        });
    });

    it("resolves nodes via qualifiedName(node) when node.qualified is omitted", async () => {
        await withTempDir("plexer-rename-qual-", async (repo) => {
            writeFiles(repo, {
                "src/calc.js": "export class Calc {\n    compute(x) { return x * 2; }\n}\n",
            });
            const syntheticGraph = {
                nodes: [
                    { id: "src/calc.js", kind: "file", path: "src/calc.js", name: "calc.js" },
                    { id: "src/calc.js#Calc.compute", kind: "method", path: "src/calc.js", name: "compute", owner: "Calc", span: "L2-L2" },
                ],
                edges: [],
            };
            const res = await applyPlexerRename(repo, "src/calc.js:Calc.compute", "evaluate", {
                graph: syntheticGraph,
                noRefresh: true,
            });
            assert.equal(res.ok, true, res.error);
            assert.match(readFileSync(join(repo, "src/calc.js"), "utf8"), /evaluate\(x\)/);
        });
    });

    it("detects namespace aliases in Python, Go, and Luau", async () => {
        await withTempDir("plexer-rename-ns-", async (repo) => {
            writeFiles(repo, {
                "pkg/mod.py": "def old_fn(x):\n    return x\n",
                "app.py": "import pkg.mod as m\nval = m.old_fn(1)\n",
                "mod2.py": "import mod\nval = mod.old_fn(2)\n",
                "util/util.go": "package util\nfunc OldFn() int { return 1 }\n",
                "main.go": "package main\nimport (\n\tu \"example.com/util\"\n)\nfunc main() { _ = u.OldFn() }\n",
                "src/helper.luau": "local M = {}\nfunction M.oldFn(x) return x end\nreturn M\n",
                "src/use.luau": "local mod = require(script.Parent.helper)\nlocal v = mod.oldFn(1)\n",
            });

            const pyGraph = {
                nodes: [
                    { id: "pkg/mod.py#old_fn", kind: "function", path: "pkg/mod.py", name: "old_fn", span: "L1-L2" },
                    { id: "app.py", kind: "file", path: "app.py", name: "app.py" },
                    { id: "mod2.py", kind: "file", path: "mod2.py", name: "mod2.py" },
                ],
                edges: [
                    { source: "app.py", target: "pkg/mod.py#old_fn", relation: "imports" },
                    { source: "mod2.py", target: "pkg/mod.py#old_fn", relation: "imports" },
                ],
            };
            const pyRes = await applyPlexerRename(repo, "pkg/mod.py:old_fn", "new_fn", { graph: pyGraph, noRefresh: true });
            assert.equal(pyRes.ok, true, pyRes.error);
            assert.match(readFileSync(join(repo, "app.py"), "utf8"), /m\.new_fn\(1\)/);
            assert.match(readFileSync(join(repo, "mod2.py"), "utf8"), /mod\.new_fn\(2\)/);

            const goGraph = {
                nodes: [
                    { id: "util/util.go#OldFn", kind: "function", path: "util/util.go", name: "OldFn", span: "L2-L2" },
                    { id: "main.go", kind: "file", path: "main.go", name: "main.go" },
                ],
                edges: [{ source: "main.go", target: "util/util.go#OldFn", relation: "imports" }],
            };
            const goRes = await applyPlexerRename(repo, "util/util.go:OldFn", "NewFn", { graph: goGraph, noRefresh: true });
            assert.equal(goRes.ok, true, goRes.error);
            assert.match(readFileSync(join(repo, "main.go"), "utf8"), /u\.NewFn\(\)/);

            const luauGraph = {
                nodes: [
                    { id: "src/helper.luau#oldFn", kind: "function", path: "src/helper.luau", name: "oldFn", span: "L2-L2" },
                    { id: "src/use.luau", kind: "file", path: "src/use.luau", name: "use.luau" },
                ],
                edges: [{ source: "src/use.luau", target: "src/helper.luau#oldFn", relation: "imports" }],
            };
            const luauRes = await applyPlexerRename(repo, "src/helper.luau:oldFn", "newFn", { graph: luauGraph, noRefresh: true });
            assert.equal(luauRes.ok, true, luauRes.error);
            assert.match(readFileSync(join(repo, "src/use.luau"), "utf8"), /mod\.newFn\(1\)/);
        });
    });

    it("traverses transitive multi-hop reexports barrels and handles cycles safely", async () => {
        await withTempDir("plexer-rename-barrel-", async (repo) => {
            writeFiles(repo, {
                "src/core.js": "export function oldSym() { return 1; }\n",
                "src/mid.js": "export { oldSym } from './core.js';\n",
                "src/top.js": "export { oldSym } from './mid.js';\n",
                "src/consumer.js": "import { oldSym } from './top.js';\nexport const x = oldSym();\n",
            });
            const graph = {
                nodes: [
                    { id: "src/core.js", kind: "file", path: "src/core.js", name: "core.js" },
                    { id: "src/core.js#oldSym", kind: "function", path: "src/core.js", name: "oldSym", span: "L1-L1" },
                    { id: "src/mid.js", kind: "file", path: "src/mid.js", name: "mid.js" },
                    { id: "src/top.js", kind: "file", path: "src/top.js", name: "top.js" },
                    { id: "src/consumer.js", kind: "file", path: "src/consumer.js", name: "consumer.js" },
                ],
                edges: [
                    { source: "src/mid.js", target: "src/core.js", relation: "reexports" },
                    { source: "src/top.js", target: "src/mid.js", relation: "reexports" },
                    { source: "src/mid.js", target: "src/top.js", relation: "reexports" }, // cycle guard
                    { source: "src/consumer.js", target: "src/top.js", relation: "imports" },
                ],
            };
            const res = await applyPlexerRename(repo, "src/core.js:oldSym", "newSym", { graph, noRefresh: true });
            assert.equal(res.ok, true, res.error);
            assert.equal(res.filesChanged, 4);
            assert.match(readFileSync(join(repo, "src/consumer.js"), "utf8"), /import \{ newSym \} from '\.\/top\.js';/);
            assert.match(readFileSync(join(repo, "src/consumer.js"), "utf8"), /export const x = newSym\(\);/);
        });
    });

    it("masks Luau comments (-- and --[[...]]) and Python triple-quoted docstrings in fallback rename", async () => {
        await withTempDir("plexer-rename-mask-", async (repo) => {
            writeFiles(repo, {
                "src/mod.luau": [
                    "-- oldFn should not change in line comment",
                    "--[[ multi-line oldFn comment ]]",
                    "local function oldFn(x) return x end",
                    "return oldFn(1)",
                    "",
                ].join("\n"),
                "src/mod.py": [
                    "def old_fn(x):",
                    '    """Docstring with "old_fn" and old_fn mention."""',
                    "    '''Single triple old_fn doc'''",
                    "    return x",
                    "res = old_fn(1)",
                    "",
                ].join("\n"),
            });
            const luauGraph = {
                nodes: [{ id: "src/mod.luau#oldFn", kind: "function", path: "src/mod.luau", name: "oldFn", span: "L3-L3" }],
                edges: [],
            };
            const luauRes = await applyPlexerRename(repo, "src/mod.luau:oldFn", "newFn", { graph: luauGraph, noRefresh: true });
            assert.equal(luauRes.ok, true, luauRes.error);
            const luauAfter = readFileSync(join(repo, "src/mod.luau"), "utf8");
            assert.match(luauAfter, /-- oldFn should not change/);
            assert.match(luauAfter, /--\[\[ multi-line oldFn comment \]\]/);
            assert.match(luauAfter, /local function newFn\(x\)/);
            assert.match(luauAfter, /return newFn\(1\)/);

            const pyGraph = {
                nodes: [{ id: "src/mod.py#old_fn", kind: "function", path: "src/mod.py", name: "old_fn", span: "L1-L4" }],
                edges: [],
            };
            const pyRes = await applyPlexerRename(repo, "src/mod.py:old_fn", "new_fn", { graph: pyGraph, noRefresh: true });
            assert.equal(pyRes.ok, true, pyRes.error);
            const pyAfter = readFileSync(join(repo, "src/mod.py"), "utf8");
            assert.match(pyAfter, /"""Docstring with "old_fn" and old_fn mention\."""/);
            assert.match(pyAfter, /'''Single triple old_fn doc'''/);
            assert.match(pyAfter, /def new_fn\(x\):/);
            assert.match(pyAfter, /res = new_fn\(1\)/);
        });
    });

    it("respects explicit --no-lsp (opts.lsp === false) in rename and CLI executeRenameAction", async () => {
        await withTempDir("plexer-rename-nolsp-", async (repo) => {
            writeFiles(repo, { "src/a.js": "export function alpha() { return 1; }\n" });
            const ctxDir = join(repo, ".ctx");
            await buildGraph(repo, { contextDir: ctxDir });
            let lspCalled = false;
            const spyPool = {
                async ensureWarmAsync() { lspCalled = true; return {}; },
                async queryTypeEdges() { lspCalled = true; return null; },
            };
            const res = await applyPlexerRename(repo, "src/a.js:alpha", "beta", {
                contextDir: ctxDir,
                lspPool: spyPool,
                lsp: false,
                dryRun: true,
                noRefresh: true,
            });
            assert.equal(res.ok, true, res.error);
            assert.equal(lspCalled, false, "opts.lsp === false must skip LSP even when lspPool is provided");

            // Also verify executeRenameAction forwards opts.lsp === false without coercing
            let out = "";
            const ctx = {
                cwd: repo,
                io: { lspPool: spyPool },
                queryRoot: () => repo,
                getGlobalDir: () => ctxDir,
                refreshBefore: async () => {},
                outLine: (s) => { out += `${s}\n`; },
                errLine: (s) => { throw new Error(s); },
                exit: () => {},
            };
            await executeRenameAction(ctx, "src/a.js:alpha", "beta", { dryRun: true, refresh: false, lsp: false });
            assert.equal(lspCalled, false, "executeRenameAction with lsp: false must not invoke lspPool");
            assert.match(out, /renamed alpha -> beta/);
        });
    });
});

describe("Phase 2A — Refactor & CLI Edit Fixes (src/edit/refactor.js + src/cli/commands/edit.js)", () => {
    it("verifies namespace import target so unrelated path.join() is never rewritten", async () => {
        await withTempDir("plexer-ref-ns-", async (repo) => {
            writeFiles(repo, {
                "src/my-join.js": "export function join(a, b) { return a + b; }\n",
                "src/barrel.js": "export * from './my-join.js';\n",
                "src/top-barrel.js": "export * from './barrel.js';\n",
                "src/caller.js": [
                    "import * as path from 'node:path';",
                    "import * as myMod from './top-barrel.js';",
                    "export function run() {",
                    "    const p = path.join('a', 'b');",
                    "    const s = myMod.join('x', 'y');",
                    "    return p + s;",
                    "}",
                    "",
                ].join("\n"),
            });
            const ctxDir = join(repo, ".ctx");
            await buildGraph(repo, { contextDir: ctxDir });
            const graph = loadGraphCached(ctxDir);
            const res = await runStructuralRefactor(repo, "change-signature", ["src/my-join.js:join"], {
                contextDir: ctxDir,
                graph,
                addParam: "sep = '-'",
                passArg: "'/'",
                apply: true,
                noRefresh: true,
            });
            assert.equal(res.ok, true, res.error);
            const caller = readFileSync(join(repo, "src/caller.js"), "utf8");
            assert.match(caller, /path\.join\('a', 'b'\)/, "unrelated path.join must stay untouched");
            assert.match(caller, /myMod\.join\('x', 'y', '\/'\)/, "transitive barrel namespace call must be rewritten");
        });
    });

    it("does not corrupt TS method/interface declarations with return types, preserves ternary calls, and preserves JS shorthand", async () => {
        await withTempDir("plexer-ref-ts-", async (repo) => {
            writeFiles(repo, {
                "src/svc.ts": [
                    "export interface ICalc {",
                    "    calc(a: number, b: number): Promise<number>;",
                    "}",
                    "export class Other {",
                    "    calc(a: number, b: number): number { return a + b; }",
                    "}",
                    "export function calc(a: number, b: number): { a: number; b: number } {",
                    "    return { a, b };",
                    "}",
                    "export function use(flag: boolean) {",
                    "    return flag ? calc(1, 2) : calc(3, 4);",
                    "}",
                    "",
                ].join("\n"),
            });
            const ctxDir = join(repo, ".ctx");
            await buildGraph(repo, { contextDir: ctxDir });
            const graph = loadGraphCached(ctxDir);
            // Target the top-level function calc using synthetic/exact graph match
            const fnNode = graph.nodes.find((n) => n.name === "calc" && n.kind === "function");
            assert.ok(fnNode, "expected function calc node");
            const narrowedGraph = { nodes: [fnNode], edges: [] };
            const res = await runStructuralRefactor(repo, "change-signature", ["src/svc.ts:calc"], {
                contextDir: ctxDir,
                graph: narrowedGraph,
                renameParam: "a:first",
                addParam: "c: number = 0",
                passArg: "9",
                apply: true,
                noRefresh: true,
            });
            assert.equal(res.ok, true, res.error);
            const after = readFileSync(join(repo, "src/svc.ts"), "utf8");
            assert.match(after, /calc\(a: number, b: number\): Promise<number>;/, "interface signature must not be corrupted");
            assert.match(after, /calc\(a: number, b: number\): number \{ return a \+ b; \}/, "other class method must not be corrupted");
            assert.match(after, /export function calc\(first: number, b: number, c: number = 0\)/);
            assert.match(after, /return \{ a: first, b \};/, "JS object shorthand must be preserved as { a: first, b }");
            assert.match(after, /flag \? calc\(1, 2, 9\) : calc\(3, 4, 9\);/, "ternary call sites must both be rewritten");
        });
    });

    it("supports Luau colon calls and Python implicit self/cls method change-signature without shifting args", async () => {
        await withTempDir("plexer-ref-poly-", async (repo) => {
            writeFiles(repo, {
                "src/calc.luau": [
                    "local Calc = {}",
                    "function Calc:add(a, b)",
                    "    return a + b",
                    "end",
                    "local out = Calc:add(1, 2)",
                    "return Calc",
                    "",
                ].join("\n"),
                "src/calc.py": [
                    "class Calc:",
                    "    def compute(self, a, b):",
                    "        return a + b",
                    "",
                    "c = Calc()",
                    "x = c.compute(10, 20)",
                    "",
                ].join("\n"),
            });

            const luauGraph = {
                nodes: [{ id: "src/calc.luau#add", kind: "method", path: "src/calc.luau", name: "add", owner: "Calc", span: "L2-L4" }],
                edges: [],
            };
            const luauRes = await runStructuralRefactor(repo, "change-signature", ["src/calc.luau:Calc.add"], {
                graph: luauGraph,
                addParam: "c",
                passArg: "3",
                apply: true,
                noRefresh: true,
            });
            assert.equal(luauRes.ok, true, luauRes.error);
            assert.match(readFileSync(join(repo, "src/calc.luau"), "utf8"), /Calc:add\(1, 2, 3\)/);

            const pyGraph = {
                nodes: [{ id: "src/calc.py#Calc.compute", kind: "method", path: "src/calc.py", name: "compute", owner: "Calc", span: "L2-L3" }],
                edges: [],
            };
            const pyRes = await runStructuralRefactor(repo, "change-signature", ["src/calc.py:Calc.compute"], {
                graph: pyGraph,
                addParam: "c=0",
                passArg: "30",
                apply: true,
                noRefresh: true,
            });
            assert.equal(pyRes.ok, true, pyRes.error);
            const pyAfter = readFileSync(join(repo, "src/calc.py"), "utf8");
            assert.match(pyAfter, /def compute\(self, a, b, c=0\):/);
            assert.match(pyAfter, /x = c\.compute\(10, 20, 30\)/, "Python self must not shift args by 1");
        });
    });

    it("split-file preserves leading shebang at line 1 when inserting imports", async () => {
        await withTempDir("plexer-split-shebang-", async (repo) => {
            writeFiles(repo, {
                "bin/tool.js": [
                    "#!/usr/bin/env node",
                    "function helper(x) { return x * 2; }",
                    "export function main() { return helper(21); }",
                    "",
                ].join("\n"),
            });
            const ctxDir = join(repo, ".ctx");
            await buildGraph(repo, { contextDir: ctxDir });
            const graph = loadGraphCached(ctxDir);
            const res = await runStructuralRefactor(repo, "split-file", ["bin/tool.js"], {
                contextDir: ctxDir,
                graph,
                symbols: "helper",
                to: "bin/helper.js",
                apply: true,
                noRefresh: true,
            });
            assert.equal(res.ok, true, res.error);
            const lines = readFileSync(join(repo, "bin/tool.js"), "utf8").split("\n");
            assert.equal(lines[0], "#!/usr/bin/env node", "shebang must remain on line 1");
            assert.match(lines[1], /^import \{ helper \} from "\.\/helper\.js";/);
        });
    });

    it("enforces --strict rollback on refactor and scopes --test to staged files even in dirty git repo", async () => {
        await withTempDir("plexer-ref-strict-", async (repo) => {
            writeFiles(repo, {
                "package.json": JSON.stringify({ name: "strict-demo", type: "module", scripts: { test: "node --test" } }),
                "src/orphan.js": "export function orphan(a) { return a + 1; }\n",
                "src/other.js": "export function other() { return 1; }\n",
                "test/other.test.js": "import test from 'node:test';\nimport { other } from '../src/other.js';\ntest('ok', () => { if (other() !== 1) throw new Error('bad'); });\n",
            });
            initGitRepo(repo);
            // Make unrelated dirty git edit on src/other.js — should NOT satisfy tests for src/orphan.js!
            writeFileSync(join(repo, "src/other.js"), "export function other() { return 1; }\n// dirty\n", "utf8");
            const ctxDir = join(repo, ".ctx");
            await buildGraph(repo, { contextDir: ctxDir });
            const graph = loadGraphCached(ctxDir);

            const before = readFileSync(join(repo, "src/orphan.js"), "utf8");
            const res = await runStructuralRefactor(repo, "change-signature", ["src/orphan.js:orphan"], {
                contextDir: ctxDir,
                graph,
                addParam: "b = 0",
                apply: true,
                test: true,
                strict: true,
                rollbackOnFail: true,
                noRefresh: true,
            });
            assert.equal(res.ok, false, "strict + 0 coupled tests must fail even when skipped: true");
            assert.equal(res.rolledBack, true, "rollbackOnFail must revert files on strict failure");
            assert.equal(readFileSync(join(repo, "src/orphan.js"), "utf8"), before);
        });
    });

    it("executeRefactorAction forwards strict/overwrite options and batch patch formats testResult", async () => {
        await withTempDir("plexer-cli-fwd-", async (repo) => {
            writeFiles(repo, {
                "package.json": JSON.stringify({ name: "cli-demo", type: "module", scripts: { test: "node --test" } }),
                "src/a.js": "export function a() { return 1; }\nexport function b() { return a(); }\n",
                "src/b.js": "// existing\n",
                "test/a.test.js": "import test from 'node:test';\nimport { a } from '../src/a.js';\ntest('a', () => { if (a() !== 1) throw new Error(); });\n",
            });
            const ctxDir = join(repo, ".ctx");
            await buildGraph(repo, { contextDir: ctxDir });

            let out = "";
            let exitCode = 0;
            const ctx = {
                cwd: repo,
                io: {},
                queryRoot: () => repo,
                getGlobalDir: () => ctxDir,
                getSessionId: () => "test-session",
                refreshBefore: async () => {},
                outLine: (s) => { out += `${s}\n`; },
                errLine: (s) => { out += `${s}\n`; },
                exit: (c) => { exitCode = c; },
            };
            // Overwrite existing src/b.js via executeRefactorAction forwarding `overwrite: true`
            await executeRefactorAction(ctx, "split-file", "src/a.js", undefined, {
                symbols: "a",
                to: "src/b.js",
                overwrite: true,
                apply: true,
                refresh: false,
            });
            assert.equal(exitCode, 0, out);
            assert.match(readFileSync(join(repo, "src/b.js"), "utf8"), /export function a/);

            // Batch patch with --test formats testResult via formatImpactTestResult
            out = "";
            exitCode = 0;
            await executePatchAction(ctx, undefined, {
                batch: JSON.stringify([{ target: "src/b.js:L1-L1", body: "export function a() { return 1; }" }]),
                test: true,
                refresh: false,
            });
            assert.equal(exitCode, 0, out);
            assert.match(out, /\[plexer test\]/);
        });
    });
});

describe("Phase 2A — Patch & LSP Format Fixes (src/edit/patch.js + src/lsp/format.js)", () => {
    it("notifies ALL batch files before calling runDiagnostics, keeps interior multi-line errors, and resolves qualifiedName", async () => {
        await withTempDir("plexer-patch-lsp-", async (repo) => {
            writeFiles(repo, {
                "src/a.ts": "export class A {\n    run(): number { return 1; }\n}\n",
                "src/b.ts": "export function b() {\n    return 2;\n}\n",
            });
            const graph = {
                nodes: [
                    { id: "src/a.ts#A.run", kind: "method", path: "src/a.ts", name: "run", owner: "A", span: "L2-L2" },
                    { id: "src/b.ts#b", kind: "function", path: "src/b.ts", name: "b", span: "L1-L3" },
                ],
                edges: [],
            };
            const events = [];
            const notifiedFiles = new Set();
            const mockPool = {
                getCachedDiagnostics() { return { warm: false, diagnostics: [] }; },
                notifyFileChanged(_root, rel) {
                    events.push(`notify:${rel}`);
                    notifiedFiles.add(rel);
                    return { warm: true };
                },
                async runDiagnostics(_root, { file }) {
                    events.push(`diag:${file}`);
                    if (file === "src/b.ts" && notifiedFiles.has("src/b.ts")) {
                        // Post-edit error at interior line 15 of a 22-line replacement!
                        return {
                            ok: true,
                            source: "lsp",
                            diagnostics: [{ file: "src/b.ts", line: 15, col: 1, severity: "error", code: "TS2322", message: "bad type" }],
                        };
                    }
                    return { ok: true, source: "lsp", diagnostics: [] };
                },
            };
            const body22 = [
                "export function b() {",
                ...Array.from({ length: 20 }, (_, i) => `    const v${i} = ${i};`),
                "    return v0;",
                "}",
            ].join("\n");
            const res = await applyMultiFilePatch(repo, [
                { target: "src/a.ts:A.run", body: "    run(): number { return 10; }" },
                { target: "src/b.ts:b", body: body22 },
            ], {
                graph,
                lspPool: mockPool,
                lsp: true,
                strictLsp: true,
                noRefresh: true,
            });

            // 1. All notify calls must precede all post-edit diag calls (skipping pre-edit baseline calls)
            const postStart = events.findIndex((e) => e.startsWith("notify:"));
            const postEvents = events.slice(postStart);
            assert.deepEqual(postEvents.slice(0, 2), ["notify:src/a.ts", "notify:src/b.ts"]);
            assert.ok(postEvents[2].startsWith("diag:"));
            // 2. Interior error on L15 must NOT be dropped and must trigger strictLsp rollback
            assert.equal(res.ok, false);
            assert.equal(res.rolledBack, true);
            assert.equal(res.lspDiagnostics.length, 1);
            assert.equal(res.lspDiagnostics[0].line, 15);
        });
    });

    it("enforces --strict rollback in applyMultiFilePatch when 0 coupled tests match", async () => {
        await withTempDir("plexer-patch-strict-", async (repo) => {
            writeFiles(repo, {
                "package.json": JSON.stringify({ name: "patch-strict", type: "module", scripts: { test: "node --test" } }),
                "src/only.js": "export const v = 1;\n",
            });
            initGitRepo(repo);
            const ctxDir = join(repo, ".ctx");
            await buildGraph(repo, { contextDir: ctxDir });
            const res = await applyMultiFilePatch(repo, [{ target: "src/only.js:L1-L1", body: "export const v = 2;" }], {
                contextDir: ctxDir,
                test: true,
                strict: true,
                rollbackOnFail: true,
                noRefresh: true,
            });
            assert.equal(res.ok, false);
            assert.equal(res.rolledBack, true);
            assert.equal(readFileSync(join(repo, "src/only.js"), "utf8"), "export const v = 1;\n");
        });
    });

    it("filterDeltaDiagnostics supports [start, end] intervals and formatDiagnostics reports unavailable for source='none'", () => {
        const diags = [
            { file: "src/a.ts", line: 20, severity: "error", code: "TS1", message: "interior error" },
            { file: "src/a.ts", line: 90, severity: "error", code: "TS2", message: "far away" },
        ];
        const filtered = filterDeltaDiagnostics(diags, { touchedLines: [[10, 35]], relFile: "src/a.ts" });
        assert.equal(filtered.length, 1);
        assert.equal(filtered[0].line, 20);

        const unavail = formatDiagnostics({ ok: true, source: "none", diagnostics: [] });
        assert.equal(
            unavail,
            "[plexer diag] unavailable (no LSP/CLI checker detected; install a language server or set PLEXER_LSP_ALLOW_LOCAL_BIN=1)",
        );
    });
});

describe("Phase 2A — Move Fixes (src/edit/move.js)", () => {
    it("rewrites Python `from pkg import old_mod` / `from . import old_mod` and Luau ReplicatedStorage/WaitForChild paths", async () => {
        await withTempDir("plexer-move-poly-", async (repo) => {
            writeFiles(repo, {
                "pkg/__init__.py": "",
                "pkg/old_mod.py": "VAL = 1\n",
                "pkg/peer.py": "from . import old_mod\nX = old_mod.VAL\n",
                "app.py": "from pkg import old_mod as om\nY = om.VAL\n",
                "src/ReplicatedStorage/Shared/OldMod.luau": "return { x = 1 }\n",
                "src/ServerScriptService/Main.luau": [
                    "local RS = game:GetService(\"ReplicatedStorage\")",
                    "local a = require(ReplicatedStorage.Shared.OldMod)",
                    "local b = require(ReplicatedStorage:WaitForChild(\"Shared\"):WaitForChild(\"OldMod\"))",
                    "local c = require(game:GetService(\"ReplicatedStorage\"):WaitForChild(\"Shared\"):WaitForChild(\"OldMod\"))",
                    "",
                ].join("\n"),
            });
            const ctxDir = join(repo, ".ctx");
            await buildGraph(repo, { contextDir: ctxDir });
            const graph = loadGraphCached(ctxDir);

            const pyMove = moveFileOrDir(repo, graph, "pkg/old_mod.py", "pkg/new_mod.py", { rebuildGraph: false });
            assert.equal(pyMove.files_moved, 1);
            assert.match(readFileSync(join(repo, "pkg/peer.py"), "utf8"), /from \. import new_mod/);
            assert.match(readFileSync(join(repo, "app.py"), "utf8"), /from pkg import new_mod as om/);

            await buildGraph(repo, { contextDir: ctxDir });
            const graph2 = loadGraphCached(ctxDir);
            const luauMove = moveFileOrDir(
                repo,
                graph2,
                "src/ReplicatedStorage/Shared/OldMod.luau",
                "src/ReplicatedStorage/Core/NewMod.luau",
                { rebuildGraph: false },
            );
            assert.equal(luauMove.files_moved, 1);
            const mainLuau = readFileSync(join(repo, "src/ServerScriptService/Main.luau"), "utf8");
            assert.match(mainLuau, /require\(ReplicatedStorage\.Core\.NewMod\)/);
            assert.match(mainLuau, /require\(ReplicatedStorage:WaitForChild\("Core"\):WaitForChild\("NewMod"\)\)/);
            assert.match(mainLuau, /require\(game:GetService\("ReplicatedStorage"\):WaitForChild\("Core"\):WaitForChild\("NewMod"\)\)/);
        });
    });
});

describe("Phase 2A — Impact Test Runner Fixes (src/test-runner/impact-test.js)", () => {
    it("falls through stub package.json, preserves Node flags, respects supportsFileArgs: false, excludes fixtures, and runs unittest", async () => {
        // 1. Fall through stub package.json to Python unittest
        await withTempDir("plexer-it-py-", async (repo) => {
            writeFiles(repo, {
                "package.json": JSON.stringify({ name: "poly", scripts: { test: "echo \"Error: no test specified\" && exit 1" } }),
                "pkg/math_ops.py": "def add(a, b):\n    return a + b\n",
                "tests/conftest.py": "# fixture helper\n",
                "tests/test_math.py": [
                    "import unittest",
                    "from pkg.math_ops import add",
                    "class TestMath(unittest.TestCase):",
                    "    def test_add(self):",
                    "        self.assertEqual(add(2, 3), 5)",
                    "",
                ].join("\n"),
            });
            const det = detectTestRunner(repo);
            assert.equal(det.kind, "unittest");
            assert.equal(det.supportsFileArgs, true);

            const ctxDir = join(repo, ".ctx");
            await buildGraph(repo, { contextDir: ctxDir });
            const dryAll = await runImpactTests(repo, { contextDir: ctxDir, all: true, dryRun: true });
            assert.equal(dryAll.command, "python3 -m unittest discover");

            const runTargeted = await runImpactTests(repo, { contextDir: ctxDir, targets: ["tests/test_math.py", "tests/conftest.py"] });
            assert.equal(runTargeted.ok, true, runTargeted.output || runTargeted.hint);
            assert.deepEqual(runTargeted.coupledTests, ["tests/test_math.py"], "conftest.py must be excluded");
            assert.equal(runTargeted.command, "python3 -m unittest tests/test_math.py");
        });

        // 2. Detects .venv/bin/pytest when present
        await withTempDir("plexer-it-venv-", async (repo) => {
            const venvPytest = join(repo, ".venv", "bin", "pytest");
            writeFiles(repo, {
                "pyproject.toml": "[project]\nname = 'demo'\n",
                ".venv/bin/pytest": "#!/bin/sh\nexit 0\n",
            });
            chmodSync(venvPytest, 0o755);
            const det = detectTestRunner(repo);
            assert.equal(det.kind, "pytest");
            assert.ok(det.cmd.endsWith(".venv/bin/pytest"));
        });

        // 3. Preserves Node flags from package.json scripts.test + respects supportsFileArgs: false on npm-test
        await withTempDir("plexer-it-flags-", async (repo) => {
            writeFiles(repo, {
                "package.json": JSON.stringify({
                    name: "node-flags",
                    scripts: { test: "node --import ./preload.js --experimental-vm-modules --env-file=.env --test" },
                }),
                "test/setup.js": "export const s = 1;\n",
                "testdata/sample_test.js": "export const fake = 1;\n",
                "test/real.test.js": "import test from 'node:test';\ntest('ok', () => {});\n",
            });
            const det = detectTestRunner(repo);
            assert.equal(det.kind, "node-test");
            assert.deepEqual(det.baseArgs, ["--import", "./preload.js", "--experimental-vm-modules", "--env-file=.env", "--test"]);
            const dry = await runImpactTests(repo, { targets: ["test/real.test.js", "test/setup.js", "testdata/sample_test.js"], dryRun: true });
            assert.deepEqual(dry.coupledTests, ["test/real.test.js"]);
            assert.equal(dry.command, "node --import ./preload.js --experimental-vm-modules --env-file=.env --test test/real.test.js");

            // npm-test must not append `-- <files>`
            writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "mocha-demo", scripts: { test: "mocha" } }), "utf8");
            const dryNpm = await runImpactTests(repo, { targets: ["test/real.test.js"], dryRun: true });
            assert.equal(dryNpm.command, "npm test");
        });

        // 4. Blast depth 3 reaches 3-hop coupled test
        await withTempDir("plexer-it-depth3-", async (repo) => {
            writeFiles(repo, {
                "package.json": JSON.stringify({ name: "d3", type: "module", scripts: { test: "node --test" } }),
                "src/a.js": "export function a() { return 1; }\n",
                "src/b.js": "import { a } from './a.js';\nexport function b() { return a(); }\n",
                "src/c.js": "import { b } from './b.js';\nexport function c() { return b(); }\n",
                "test/c.test.js": "import test from 'node:test';\nimport { c } from '../src/c.js';\ntest('c', () => { if (c() !== 1) throw new Error(); });\n",
            });
            const ctxDir = join(repo, ".ctx");
            await buildGraph(repo, { contextDir: ctxDir });
            const dry = await runImpactTests(repo, { contextDir: ctxDir, targets: ["src/a.js"], dryRun: true });
            assert.deepEqual(dry.coupledTests, ["test/c.test.js"]);
        });
    });
});

describe("Phase 2A — LSP Pool, Registry & Fuse Fixes", () => {
    it("registry drops --incremental from tsc cliFallback to avoid untracked tsconfig.tsbuildinfo", async () => {
        await withTempDir("plexer-reg-tsc-", async (repo) => {
            const fakeTsc = join(repo, "node_modules", ".bin", "tsc");
            writeFiles(repo, {
                "tsconfig.json": "{}\n",
                "node_modules/.bin/tsc": "#!/bin/sh\nexit 0\n",
            });
            chmodSync(fakeTsc, 0o755);
            const targets = detectRepoLspTargets(repo, { allowLocalBin: true });
            const ts = targets.find((t) => t.id === "typescript");
            assert.ok(ts && ts.cliCmd, "expected typescript target with cliCmd");
            assert.equal(ts.cliCmd.args.includes("--incremental"), false, "tsc cliFallback must not include --incremental");
        });
    });

    it("fuse.resolveSymbolIdentifierPos skips decorators and comments up to +12 lines", async () => {
        await withTempDir("plexer-fuse-dec-", async (repo) => {
            writeFiles(repo, {
                "src/handler.py": [
                    "# comment mentioning compute",
                    "@app.route('/compute')",
                    "@auth_required",
                    "@rate_limit",
                    "@cache(key='compute')",
                    "@metrics",
                    "def compute(x):",
                    "    return x",
                    "",
                ].join("\n"),
            });
            const pos = resolveSymbolIdentifierPos(repo, { path: "src/handler.py", name: "compute", span: "L1-L8" });
            assert.equal(pos.line1, 7);
            assert.equal(pos.col0, 4);
        });
    });

    it("pool skips redundant didChange when text is unchanged, avoids stale timeout diagnostics, and uses CLI for repo-wide diag", async () => {
        await withTempDir("plexer-lsp-pool-", async (repo) => {
            const logFile = join(repo, "lsp-events.log");
            const mockLspScript = join(repo, "mock-lsp.mjs");
            const mockCliScript = join(repo, "mock-cli.mjs");
            writeFiles(repo, {
                "tsconfig.json": "{}\n",
                "src/a.ts": "export const a: number = 1;\n",
                "mock-cli.mjs": [
                    "console.log('src/b.ts(2,1): error TS2322: workspace cli error');",
                    "process.exit(1);",
                ].join("\n"),
                "mock-lsp.mjs": [
                    "import { appendFileSync } from 'node:fs';",
                    `const logFile = ${JSON.stringify(logFile)};`,
                    "let buf = Buffer.alloc(0);",
                    "function send(msg) {",
                    "  const body = Buffer.from(JSON.stringify(msg), 'utf8');",
                    "  process.stdout.write(`Content-Length: ${body.length}\\r\\n\\r\\n`);",
                    "  process.stdout.write(body);",
                    "}",
                    "process.stdin.on('data', (chunk) => {",
                    "  buf = Buffer.concat([buf, chunk]);",
                    "  while (true) {",
                    "    const idx = buf.indexOf('\\r\\n\\r\\n');",
                    "    if (idx < 0) break;",
                    "    const hdr = buf.slice(0, idx).toString('utf8');",
                    "    const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);",
                    "    if (!m) break;",
                    "    const len = Number(m[1]);",
                    "    if (buf.length < idx + 4 + len) break;",
                    "    const msg = JSON.parse(buf.slice(idx + 4, idx + 4 + len).toString('utf8'));",
                    "    buf = buf.slice(idx + 4 + len);",
                    "    if (msg.method === 'initialize') {",
                    "      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });",
                    "    } else if (msg.method === 'textDocument/didOpen') {",
                    "      appendFileSync(logFile, `didOpen:${msg.params.textDocument.version}\\n`);",
                    "      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: msg.params.textDocument.uri, version: msg.params.textDocument.version, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, code: 'OLD', message: 'stale error' }] } });",
                    "    } else if (msg.method === 'textDocument/didChange') {",
                    "      appendFileSync(logFile, `didChange:${msg.params.textDocument.version}\\n`);",
                    "      // Deliberately DO NOT publish diagnostics for v2 to test stale-version timeout!",
                    "    } else if (msg.method === 'shutdown') {",
                    "      send({ jsonrpc: '2.0', id: msg.id, result: null });",
                    "    }",
                    "  }",
                    "});",
                ].join("\n"),
            });

            const spec = {
                id: "typescript",
                configMarkers: ["tsconfig.json"],
                extensions: [".ts"],
                lspBinaries: [[process.execPath, [mockLspScript]]],
                cliFallback: [process.execPath, [mockCliScript]],
            };
            const pool = createLspPool({ specsOverride: [spec] });
            try {
                // 1. Initial diagnostics opens v1 and receives v1 diag
                const d1 = await pool.runDiagnostics(repo, { file: "src/a.ts", timeoutMs: 2000 });
                assert.equal(d1.source, "lsp");
                assert.equal(d1.diagnostics.length, 1);

                // 2. Second call with UNCHANGED text must NOT send didChange!
                const d2 = await pool.runDiagnostics(repo, { file: "src/a.ts", timeoutMs: 2000 });
                assert.equal(d2.source, "lsp");
                const events1 = readFileSync(logFile, "utf8").trim().split("\n");
                assert.deepEqual(events1, ["didOpen:1"], "unchanged text must skip didChange");

                // 3. Modify file -> v2 didChange sent, LSP never publishes v2 -> must NOT return stale v1 diag as fresh!
                writeFileSync(join(repo, "src/a.ts"), "export const a: number = 2;\n", "utf8");
                const d3 = await pool.runDiagnostics(repo, { file: "src/a.ts", timeoutMs: 300 });
                assert.equal(d3.source, "cli", "stale timeout must fall through to CLI fallback instead of returning stale v1 diag");

                // 4. Repo-wide diagnostics (`file: null`) runs full workspace CLI fallback
                const dAll = await pool.runDiagnostics(repo, { file: null, timeoutMs: 2000 });
                assert.equal(dAll.source, "cli");
                assert.equal(dAll.diagnostics.length, 1);
                assert.equal(dAll.diagnostics[0].file, "src/b.ts");
            } finally {
                await pool.shutdownAll();
            }

            // 5. Stale timeout WITHOUT CLI fallback reports timedOut + stale + ok:false (never stale pre-edit diags)
            const noCliSpec = {
                id: "typescript",
                configMarkers: ["tsconfig.json"],
                extensions: [".ts"],
                lspBinaries: [[process.execPath, [mockLspScript]]],
                cliFallback: null,
            };
            const pool2 = createLspPool({ specsOverride: [noCliSpec] });
            try {
                writeFileSync(join(repo, "src/a.ts"), "export const a: number = 1;\n", "utf8");
                const r1 = await pool2.runDiagnostics(repo, { file: "src/a.ts", timeoutMs: 2000 });
                assert.equal(r1.ok, true);
                assert.equal(r1.diagnostics.length, 1);
                writeFileSync(join(repo, "src/a.ts"), "export const a: number = 3;\n", "utf8");
                const r2 = await pool2.runDiagnostics(repo, { file: "src/a.ts", timeoutMs: 250 });
                assert.equal(r2.ok, false);
                assert.equal(r2.timedOut, true);
                assert.equal(r2.stale, true);
                assert.deepEqual(r2.diagnostics, [], "must not return stale pre-edit cached diagnostics as fresh");
            } finally {
                await pool2.shutdownAll();
            }
        });
    });

    it("pool honors caller timeoutMs > 1500ms instead of unconditionally clamping to 1500ms", async () => {
        await withTempDir("plexer-lsp-timeout-", async (repo) => {
            const slowLspScript = join(repo, "slow-lsp.mjs");
            writeFiles(repo, {
                "tsconfig.json": "{}\n",
                "src/a.ts": "export const a = 1;\n",
                "slow-lsp.mjs": [
                    "let buf = Buffer.alloc(0);",
                    "function send(msg) {",
                    "  const body = Buffer.from(JSON.stringify(msg), 'utf8');",
                    "  process.stdout.write(`Content-Length: ${body.length}\\r\\n\\r\\n`);",
                    "  process.stdout.write(body);",
                    "}",
                    "process.stdin.on('data', (chunk) => {",
                    "  buf = Buffer.concat([buf, chunk]);",
                    "  while (true) {",
                    "    const idx = buf.indexOf('\\r\\n\\r\\n');",
                    "    if (idx < 0) break;",
                    "    const hdr = buf.slice(0, idx).toString('utf8');",
                    "    const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);",
                    "    if (!m) break;",
                    "    const len = Number(m[1]);",
                    "    if (buf.length < idx + 4 + len) break;",
                    "    const msg = JSON.parse(buf.slice(idx + 4, idx + 4 + len).toString('utf8'));",
                    "    buf = buf.slice(idx + 4 + len);",
                    "    if (msg.method === 'initialize') {",
                    "      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });",
                    "    } else if (msg.method === 'textDocument/didOpen') {",
                    "      setTimeout(() => {",
                    "        send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: msg.params.textDocument.uri, version: msg.params.textDocument.version, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, code: 'SLOW', message: 'arrived after 1700ms' }] } });",
                    "      }, 1700);",
                    "    } else if (msg.method === 'shutdown') {",
                    "      send({ jsonrpc: '2.0', id: msg.id, result: null });",
                    "    }",
                    "  }",
                    "});",
                ].join("\n"),
            });
            const pool = createLspPool({
                specsOverride: [{
                    id: "typescript",
                    configMarkers: ["tsconfig.json"],
                    extensions: [".ts"],
                    lspBinaries: [[process.execPath, [slowLspScript]]],
                    cliFallback: null,
                }],
            });
            try {
                const res = await pool.runDiagnostics(repo, { file: "src/a.ts", timeoutMs: 3000 });
                assert.equal(res.ok, true);
                assert.equal(res.timedOut, false);
                assert.equal(res.diagnostics.length, 1);
                assert.equal(res.diagnostics[0].code, "SLOW");
            } finally {
                await pool.shutdownAll();
            }
        });
    });
});

describe("Phase 2A — Exec Fixes (src/exec/run.js + src/exec/compress.js)", () => {
    it("bounds spawnCaptured memory with head+tail retention and cleans up signal listeners", async () => {
        const cap = createHeadTailCapture(128);
        cap.append("HEAD_START_" + "A".repeat(100));
        cap.append("M".repeat(500));
        cap.append("TAIL_END_MARKER");
        const rendered = cap.toString();
        assert.match(rendered, /^HEAD_START_/);
        assert.match(rendered, /bytes omitted from middle/);
        assert.match(rendered, /TAIL_END_MARKER$/);

        const beforeSigInt = process.listenerCount("SIGINT");
        const beforeSigTerm = process.listenerCount("SIGTERM");
        const res = await spawnCaptured({
            cmdArgv: [process.execPath, "-e", "process.stdout.write('START\\n' + 'x'.repeat(4000) + '\\nFINAL_TAIL')"],
            maxCaptureBytes: 256,
        });
        assert.equal(res.exitCode, 0);
        assert.match(res.stdout, /^START/);
        assert.match(res.stdout, /FINAL_TAIL$/);
        assert.match(res.stdout, /bytes omitted from middle/);
        assert.equal(process.listenerCount("SIGINT"), beforeSigInt, "SIGINT listener must be cleaned up");
        assert.equal(process.listenerCount("SIGTERM"), beforeSigTerm, "SIGTERM listener must be cleaned up");
    });

    it("excludes watch/dev commands from shouldAutoCompressCommand while keeping one-shot commands", () => {
        assert.equal(shouldAutoCompressCommand("npm run dev"), false);
        assert.equal(shouldAutoCompressCommand("vitest"), false);
        assert.equal(shouldAutoCompressCommand("npx vitest"), false);
        assert.equal(shouldAutoCompressCommand("jest --watch"), false);
        assert.equal(shouldAutoCompressCommand("node --test --watch"), false);
        assert.equal(shouldAutoCompressCommand("docker compose up"), false);

        assert.equal(shouldAutoCompressCommand("vitest run"), true);
        assert.equal(shouldAutoCompressCommand("npx vitest run"), true);
        assert.equal(shouldAutoCompressCommand("npm test"), true);
        assert.equal(shouldAutoCompressCommand("docker compose build"), true);
    });

    it("sets truncated: true on exitCode !== 0 whenever context lines were collapsed so spill logs are written", () => {
        const noisyFail = [
            ...Array.from({ length: 90 }, (_, i) => `✔ passing test ${i} (1ms)`),
            "✖ failing test boom",
            "AssertionError: expected 1 to equal 2",
        ].join("\n");
        const res = compressCommandOutput("node --test", noisyFail, { exitCode: 1, maxBytes: 12000 });
        assert.equal(res.filtered, true);
        assert.equal(res.truncated, true, "collapsed lines on failure must set truncated: true for spill log");
    });
});
