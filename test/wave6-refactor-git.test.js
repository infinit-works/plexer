import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
    MAX_COMMITS_INDEXED,
    MAX_FILES_PER_COMMIT,
    MIN_COCHANGE_COMMITS,
    MIN_COCHANGE_SCORE,
    queryCochangePartners,
    queryGitCommitHistory,
    recentCommitsForFile,
    syncGitHistoryIndex,
} from "../src/ask/git-history.js";
import { contextDirFor } from "../src/context/node-file.js";
import { formatRefactorResult, runStructuralRefactor } from "../src/edit/refactor.js";
import { buildGraph } from "../src/graph/build.js";
import { closeSqliteStores } from "../src/storage/sqlite-store.js";

async function withTmpRepoAsync(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return await fn(dir);
    } finally {
        try { closeSqliteStores(contextDirFor(dir)); } catch { /* ignore */ }
        rmSync(dir, { recursive: true, force: true });
    }
}

function withTmpRepo(prefix, fn) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    try {
        return fn(dir);
    } finally {
        try { closeSqliteStores(contextDirFor(dir)); } catch { /* ignore */ }
        rmSync(dir, { recursive: true, force: true });
    }
}

function runGit(cwd, args) {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Plexer Test",
            GIT_AUTHOR_EMAIL: "test@plexer.local",
            GIT_COMMITTER_NAME: "Plexer Test",
            GIT_COMMITTER_EMAIL: "test@plexer.local",
        },
    });
}

describe("Wave 6 Track #4: Deterministic AST Structural Refactors (src/edit/refactor.js)", () => {
    it("change-signature: reorders, removes, and adds param across definition + cross-file call sites, skips spread, guards syntax, dry-run by default", async () => {
        await withTmpRepoAsync("plexer-w6-chsig-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            const mathPath = join(repo, "src", "math.js");
            const callerPath = join(repo, "src", "caller.js");

            const origMath = [
                "export function compute(a, b, unused) {",
                "    return a * 10 + b;",
                "}",
                "",
                "export function selfCall() {",
                "    return compute(2, 3, 99);",
                "}",
                "",
            ].join("\n");

            const origCaller = [
                'import { compute } from "./math.js";',
                "",
                "export function runBasic() {",
                "    return compute(4, 5, 100);",
                "}",
                "",
                "export function runSpread(args) {",
                "    return compute(...args);",
                "}",
                "",
            ].join("\n");

            writeFileSync(mathPath, origMath, "utf8");
            writeFileSync(callerPath, origCaller, "utf8");
            await buildGraph(repo);

            // 1. Dry-run by default: plans edits without touching disk
            const dry = await runStructuralRefactor(repo, "change-signature", ["src/math.js:compute"], {
                removeParam: "unused",
                reorder: "b,a",
                addParam: "scale = 1",
                passArg: "2",
            });
            assert.equal(dry.ok, true);
            assert.equal(dry.dryRun, true);
            assert.equal(dry.applied, false);
            assert.equal(dry.plannedEdits.length, 2);
            assert.ok(dry.warnings.some((w) => /spread/i.test(w)), "expected spread-call warning");
            assert.equal(readFileSync(mathPath, "utf8"), origMath, "dry-run must not mutate math.js");
            assert.equal(readFileSync(callerPath, "utf8"), origCaller, "dry-run must not mutate caller.js");
            assert.match(formatRefactorResult(dry), /\[dry-run\].*change-signature/);

            // 2. Syntax guard aborts on invalid param expression and writes ZERO files
            const bad = await runStructuralRefactor(repo, "change-signature", ["src/math.js:compute"], {
                addParam: "broken === = ((",
                apply: true,
            });
            assert.equal(bad.ok, false);
            assert.equal(bad.applied, false);
            assert.match(bad.error, /syntax guard aborted/i);
            assert.equal(readFileSync(mathPath, "utf8"), origMath, "syntax-guard abort must not mutate disk");

            // 3. Apply cleanly
            const applied = await runStructuralRefactor(repo, "change-signature", ["src/math.js:compute"], {
                removeParam: "unused",
                reorder: "b,a",
                addParam: "scale = 1",
                passArg: "2",
                apply: true,
            });
            assert.equal(applied.ok, true);
            assert.equal(applied.applied, true);
            assert.equal(applied.dryRun, false);
            assert.equal(applied.callSitesUpdated, 2);

            const nextMath = readFileSync(mathPath, "utf8");
            const nextCaller = readFileSync(callerPath, "utf8");
            assert.match(nextMath, /export function compute\(b, a, scale = 1\)/);
            assert.match(nextMath, /return compute\(3, 2, 2\);/);
            assert.match(nextCaller, /return compute\(5, 4, 2\);/);
            assert.match(nextCaller, /return compute\(\.\.\.args\);/, "spread call must remain untouched");

            // 4. addParam with default and NO passArg only updates definition, not call sites
            const defOnly = await runStructuralRefactor(repo, "change-signature", ["src/math.js:compute"], {
                addParam: "opts = {}",
                apply: true,
            });
            assert.equal(defOnly.ok, true);
            assert.equal(defOnly.callSitesUpdated, 0);
            assert.equal(defOnly.plannedEdits.length, 1);
            assert.match(readFileSync(mathPath, "utf8"), /export function compute\(b, a, scale = 1, opts = \{\}\)/);
            assert.match(readFileSync(callerPath, "utf8"), /return compute\(5, 4, 2\);/);
        });
    });

    it("extract: extracts lines with free variables and return value into a runnable helper function", async () => {
        await withTmpRepoAsync("plexer-w6-extract-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            const filePath = join(repo, "src", "invoice.js");
            const orig = [
                "export function totalPrice(items, taxRate) {",
                "    const discount = 5;",
                "    let subtotal = 0;",
                "    for (const item of items) {",
                "        subtotal += item.price;",
                "    }",
                "    const discounted = subtotal - discount;",
                "    return discounted * (1 + taxRate);",
                "}",
                "",
            ].join("\n");
            writeFileSync(filePath, orig, "utf8");
            await buildGraph(repo);

            // Dry-run first
            const dry = await runStructuralRefactor(repo, "extract", ["src/invoice.js:L3-L7", "computeDiscountedSubtotal"]);
            assert.equal(dry.ok, true);
            assert.equal(dry.dryRun, true);
            assert.deepEqual(dry.params, ["items", "discount"]);
            assert.deepEqual(dry.outputs, ["discounted"]);
            assert.equal(readFileSync(filePath, "utf8"), orig);

            // Apply and dynamically import to verify exact runtime behavior
            const res = await runStructuralRefactor(repo, "extract", ["src/invoice.js:L3-L7", "computeDiscountedSubtotal"], {
                apply: true,
            });
            assert.equal(res.ok, true);
            assert.equal(res.applied, true);

            const after = readFileSync(filePath, "utf8");
            assert.match(after, /function computeDiscountedSubtotal\(items, discount\)/);
            assert.match(after, /return discounted;/);
            assert.match(after, /const discounted = computeDiscountedSubtotal\(items, discount\);/);

            const mod = await import(`${pathToFileURL(filePath).href}?t=${Date.now()}`);
            assert.equal(mod.totalPrice([{ price: 20 }, { price: 15 }], 0.1), 33);
        });
    });

    it("prune-dead: transitively removes unusedA -> unusedB and orphaned import across 2 iterations while keeping live exports", async () => {
        await withTmpRepoAsync("plexer-w6-prune-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            const depPath = join(repo, "src", "dep.js");
            const utilPath = join(repo, "src", "util.js");

            writeFileSync(
                depPath,
                [
                    "export function usedHelper(x) { return x + 1; }",
                    "export function orphanHelper(x) { return x * 2; }",
                    "",
                ].join("\n"),
                "utf8",
            );

            const origUtil = [
                'import { usedHelper, orphanHelper } from "./dep.js";',
                "",
                "function unusedB(n) {",
                "    return orphanHelper(n);",
                "}",
                "",
                "function unusedA(n) {",
                "    return unusedB(n) + 1;",
                "}",
                "",
                "export function liveEntry(x) {",
                "    return usedHelper(x);",
                "}",
                "",
            ].join("\n");
            writeFileSync(utilPath, origUtil, "utf8");
            await buildGraph(repo);

            // Dry-run leaves disk untouched
            const dry = await runStructuralRefactor(repo, "prune-dead", [], { in: "src" });
            assert.equal(dry.ok, true);
            assert.equal(dry.dryRun, true);
            assert.ok(dry.iterations >= 2, `expected >= 2 iterations for transitive chain, got ${dry.iterations}`);
            assert.equal(readFileSync(utilPath, "utf8"), origUtil);

            // Apply
            const applied = await runStructuralRefactor(repo, "prune-dead", [], { in: "src", apply: true });
            assert.equal(applied.ok, true);
            assert.equal(applied.applied, true);
            assert.ok(applied.iterations >= 2);

            const prunedNames = applied.prunedSymbols.map((s) => s.symbol);
            assert.ok(prunedNames.includes("unusedA"), "expected unusedA to be pruned");
            assert.ok(prunedNames.includes("unusedB"), "expected unusedB to be pruned");

            const nextUtil = readFileSync(utilPath, "utf8");
            assert.doesNotMatch(nextUtil, /\bunusedA\b/);
            assert.doesNotMatch(nextUtil, /\bunusedB\b/);
            assert.doesNotMatch(nextUtil, /\borphanHelper\b/, "orphaned import specifier should be pruned");
            assert.match(nextUtil, /import \{ usedHelper \} from "\.\/dep\.js";/);
            assert.match(nextUtil, /export function liveEntry\(x\)/);

            const mod = await import(`${pathToFileURL(utilPath).href}?t=${Date.now()}`);
            assert.equal(mod.liveEntry(41), 42);
        });
    });

    it("split-file: moves selected symbols to destination module, rewrites caller imports, and imports cleanly at runtime", async () => {
        await withTmpRepoAsync("plexer-w6-split-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            const monoPath = join(repo, "src", "kit.js");
            const callerPath = join(repo, "src", "app.js");
            const dstPath = join(repo, "src", "fmt.js");

            const origMono = [
                'import { basename } from "node:path";',
                "",
                "const PREFIX = \"[kit]\";",
                "",
                "export function add(a, b) {",
                "    return a + b;",
                "}",
                "",
                "export function formatLabel(filePath) {",
                "    return `${PREFIX}:${basename(filePath)}`;",
                "}",
                "",
            ].join("\n");

            const origCaller = [
                'import { add, formatLabel } from "./kit.js";',
                "",
                "export function demo(p) {",
                "    return `${formatLabel(p)}=${add(2, 3)}`;",
                "}",
                "",
            ].join("\n");

            writeFileSync(monoPath, origMono, "utf8");
            writeFileSync(callerPath, origCaller, "utf8");
            await buildGraph(repo);

            // Dry-run leaves disk untouched and does not create dst
            const dry = await runStructuralRefactor(repo, "split-file", ["src/kit.js"], {
                symbols: "formatLabel",
                to: "src/fmt.js",
            });
            assert.equal(dry.ok, true);
            assert.equal(dry.dryRun, true);
            assert.equal(existsSync(dstPath), false);
            assert.equal(readFileSync(callerPath, "utf8"), origCaller);

            // Apply
            const res = await runStructuralRefactor(repo, "split-file", ["src/kit.js"], {
                symbols: "formatLabel",
                to: "src/fmt.js",
                apply: true,
            });
            assert.equal(res.ok, true);
            assert.equal(res.applied, true);
            assert.equal(res.callersUpdated, 1);
            assert.equal(existsSync(dstPath), true);

            const nextMono = readFileSync(monoPath, "utf8");
            const nextDst = readFileSync(dstPath, "utf8");
            const nextCaller = readFileSync(callerPath, "utf8");

            assert.match(nextMono, /export const PREFIX = "\[kit\]";/, "shared internal dependency exported cleanly");
            assert.doesNotMatch(nextMono, /function formatLabel/);
            assert.match(nextDst, /import \{ basename \} from "node:path";/);
            assert.match(nextDst, /import \{ PREFIX \} from "\.\/kit\.js";/);
            assert.match(nextDst, /export function formatLabel\(filePath\)/);
            assert.match(nextCaller, /import \{ add \} from "\.\/kit\.js";/);
            assert.match(nextCaller, /import \{ formatLabel \} from "\.\/fmt\.js";/);

            const appMod = await import(`${pathToFileURL(callerPath).href}?t=${Date.now()}`);
            assert.equal(appMod.demo("/tmp/example.txt"), "[kit]:example.txt=5");
        });
    });

    it("split-file --by-cluster: automatically isolates a cohesive connected component", async () => {
        await withTmpRepoAsync("plexer-w6-split-cluster-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            const srcPath = join(repo, "src", "mixed.js");
            writeFileSync(
                srcPath,
                [
                    "function coreHelper(n) { return n * 2; }",
                    "export function coreA(n) { return coreHelper(n) + 1; }",
                    "export function coreB(n) { return coreHelper(n) + 2; }",
                    "",
                    "function slugHelper(s) { return s.trim().toLowerCase(); }",
                    "export function makeSlug(s) { return slugHelper(s).replace(/\\s+/g, '-'); }",
                    "",
                ].join("\n"),
                "utf8",
            );
            await buildGraph(repo);

            const res = await runStructuralRefactor(repo, "split-file", ["src/mixed.js"], {
                byCluster: true,
                apply: true,
            });
            assert.equal(res.ok, true);
            assert.equal(res.destinationFile, "src/mixed-extracted.js");
            assert.ok(res.movedSymbols.includes("makeSlug"));
            assert.ok(res.movedSymbols.includes("slugHelper"));

            const dstMod = await import(`${pathToFileURL(join(repo, "src", "mixed-extracted.js")).href}?t=${Date.now()}`);
            assert.equal(dstMod.makeSlug("  Hello World "), "hello-world");
        });
    });

    it("change-signature: renameParam preserves object keys, rewrites aliased & namespace calls, and rolls back on failing tests", async () => {
        await withTmpRepoAsync("plexer-w6-chsig-edge-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "test"), { recursive: true });
            const libPath = join(repo, "src", "lib.js");
            const aliasCallerPath = join(repo, "src", "alias.js");
            const nsCallerPath = join(repo, "src", "ns.js");
            const testPath = join(repo, "test", "lib.test.js");

            const origLib = [
                "export function area(a, b) {",
                "    const meta = { a: 'keep-key' };",
                "    return meta.a ? a * b : 0;",
                "}",
                "",
            ].join("\n");
            writeFileSync(libPath, origLib, "utf8");
            writeFileSync(aliasCallerPath, 'import { area as calcArea } from "./lib.js";\nexport const r1 = () => calcArea(3, 4);\n', "utf8");
            writeFileSync(nsCallerPath, 'import * as lib from "./lib.js";\nexport const r2 = () => lib.area(5, 6);\n', "utf8");
            writeFileSync(
                testPath,
                [
                    'import assert from "node:assert/strict";',
                    'import { test } from "node:test";',
                    'import { area } from "../src/lib.js";',
                    'test("area expects exact 2-arg behavior", () => {',
                    "    assert.equal(area(3, 4), 12);",
                    "});",
                    "",
                ].join("\n"),
                "utf8",
            );
            writeFileSync(join(repo, "package.json"), JSON.stringify({ type: "module", scripts: { test: "node --test" } }), "utf8");
            await buildGraph(repo);

            // renameParam preserves `{ a: 'keep-key' }` and `meta.a` while renaming param `a` -> `width`
            const renamed = await runStructuralRefactor(repo, "change-signature", ["src/lib.js:area"], {
                renameParam: "a:width",
                apply: true,
            });
            assert.equal(renamed.ok, true);
            const afterRename = readFileSync(libPath, "utf8");
            assert.match(afterRename, /export function area\(width, b\)/);
            assert.match(afterRename, /const meta = \{ a: 'keep-key' \};/);
            assert.match(afterRename, /return meta\.a \? width \* b : 0;/);

            // Reorder + aliased & namespace call sites
            const reordered = await runStructuralRefactor(repo, "change-signature", ["src/lib.js:area"], {
                reorder: "b,width",
                apply: true,
            });
            assert.equal(reordered.ok, true);
            assert.match(readFileSync(aliasCallerPath, "utf8"), /calcArea\(4, 3\)/);
            assert.match(readFileSync(nsCallerPath, "utf8"), /lib\.area\(6, 5\)/);

            // Break test intentionally via removeParam + test + rollbackOnFail
            const beforeBreak = readFileSync(libPath, "utf8");
            const rb = await runStructuralRefactor(repo, "change-signature", ["src/lib.js:area"], {
                removeParam: 1,
                apply: true,
                test: true,
                rollbackOnFail: true,
            });
            assert.equal(rb.ok, false);
            assert.equal(rb.testsFailed, true);
            assert.equal(rb.rolledBack, true);
            assert.equal(readFileSync(libPath, "utf8"), beforeBreak, "rollbackOnFail must restore exact original file");
        });
    });

    it("extract: supports Python functions and mutated enclosing variables", async () => {
        await withTmpRepoAsync("plexer-w6-extract-py-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            const pyPath = join(repo, "src", "calc.py");
            writeFileSync(
                pyPath,
                [
                    "def score_items(items, bonus):",
                    "    total = 0",
                    "    for x in items:",
                    "        total += x * 2",
                    "    total += bonus",
                    "    return total",
                    "",
                ].join("\n"),
                "utf8",
            );
            await buildGraph(repo);

            const res = await runStructuralRefactor(repo, "extract", ["src/calc.py:L3-L5", "accumulate_score"], {
                apply: true,
            });
            assert.equal(res.ok, true);
            assert.deepEqual(res.params, ["items", "bonus", "total"]);
            assert.deepEqual(res.outputs, ["total"]);
            const after = readFileSync(pyPath, "utf8");
            assert.match(after, /def accumulate_score\(items, bonus, total\):/);
            assert.match(after, /return total/);
            assert.match(after, /total = accumulate_score\(items, bonus, total\)/);
        });
    });

    it("prune-dead: preserves side-effectful initializers and dynamic string references", async () => {
        await withTmpRepoAsync("plexer-w6-prune-safe-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            const filePath = join(repo, "src", "safe.js");
            writeFileSync(
                filePath,
                [
                    "function boot() { return 1; }",
                    "const started = boot();",
                    "function dynamicTarget() { return 2; }",
                    'export const REGISTRY = ["dynamicTarget"];',
                    "function trulyDead() { return 3; }",
                    "",
                ].join("\n"),
                "utf8",
            );
            await buildGraph(repo);

            const res = await runStructuralRefactor(repo, "prune-dead", [], { apply: true });
            assert.equal(res.ok, true);
            const after = readFileSync(filePath, "utf8");
            assert.match(after, /const started = boot\(\);/, "side-effectful call initializer must be preserved");
            assert.match(after, /function boot\(\)/, "callee of side-effectful initializer must be preserved");
            assert.match(after, /function dynamicTarget\(\)/, "string-referenced symbol must be preserved");
            assert.doesNotMatch(after, /trulyDead/, "truly dead pure function must be removed");
        });
    });

    it("split-file: rewrites CJS require() callers and cross-directory relative imports", async () => {
        await withTmpRepoAsync("plexer-w6-split-cjs-", async (repo) => {
            mkdirSync(join(repo, "src"), { recursive: true });
            writeFileSync(join(repo, "src", "const.js"), "export const FACTOR = 10;\n", "utf8");
            writeFileSync(
                join(repo, "src", "ops.js"),
                [
                    'import { FACTOR } from "./const.js";',
                    "export function keep(x) { return x + 1; }",
                    "export function moved(x) { return x * FACTOR; }",
                    "",
                ].join("\n"),
                "utf8",
            );
            writeFileSync(
                join(repo, "src", "cjs-caller.cjs"),
                'const { keep, moved } = require("./ops.js");\nmodule.exports = { keep, moved };\n',
                "utf8",
            );
            await buildGraph(repo);

            const res = await runStructuralRefactor(repo, "split-file", ["src/ops.js"], {
                symbols: "moved",
                to: "src/sub/moved.js",
                apply: true,
            });
            assert.equal(res.ok, true);
            const dstText = readFileSync(join(repo, "src", "sub", "moved.js"), "utf8");
            assert.match(dstText, /import \{ FACTOR \} from "\.\.\/const\.js";/, "relative import rewritten for nested destination dir");
            const callerText = readFileSync(join(repo, "src", "cjs-caller.cjs"), "utf8");
            assert.match(callerText, /const \{ keep \} = require\("\.\/ops\.js"\);/);
            assert.match(callerText, /const \{ moved \} = require\("\.\/sub\/moved\.js"\);/);
        });
    });
});

describe("Wave 6 Track #6: Git Commit-Message & Co-Change Index (src/ask/git-history.js)", () => {
    it("exports expected guardrails and cleanly no-ops on gitless directories", () => {
        assert.equal(MAX_COMMITS_INDEXED, 500);
        assert.equal(MAX_FILES_PER_COMMIT, 15);
        assert.equal(MIN_COCHANGE_COMMITS, 3);
        assert.equal(MIN_COCHANGE_SCORE, 0.25);

        withTmpRepo("plexer-w6-nogit-", (dir) => {
            const ctxDir = contextDirFor(dir);
            const syncRes = syncGitHistoryIndex(dir, ctxDir);
            assert.equal(syncRes.available, false);
            assert.deepEqual(queryGitCommitHistory(ctxDir, "stale websocket timeout"), []);
            assert.deepEqual(queryCochangePartners(ctxDir, ["src/schema.js"]), []);
            assert.deepEqual(recentCommitsForFile(ctxDir, "src/schema.js"), []);
        });
    });

    it("indexes commits & co-change in SQLite, ignores 20-file bulk commits, matches symptom wording, and is instant/idempotent on repeat sync", () => {
        withTmpRepo("plexer-w6-git-hist-", (repo) => {
            const ctxDir = contextDirFor(repo);
            mkdirSync(join(repo, "src"), { recursive: true });
            mkdirSync(join(repo, "bulk"), { recursive: true });

            runGit(repo, ["init"]);
            runGit(repo, ["config", "user.email", "test@plexer.local"]);
            runGit(repo, ["config", "user.name", "Plexer Test"]);

            // Commit 1: schema.js + migration.js (shared #1)
            writeFileSync(join(repo, "src", "schema.js"), "export const v = 1;\n");
            writeFileSync(join(repo, "src", "migration.js"), "export const m = 1;\n");
            runGit(repo, ["add", "."]);
            runGit(repo, ["commit", "-m", "add initial users table and migration"]);

            // Commit 2: schema.js + migration.js (shared #2)
            writeFileSync(join(repo, "src", "schema.js"), "export const v = 2;\n");
            writeFileSync(join(repo, "src", "migration.js"), "export const m = 2;\n");
            runGit(repo, ["add", "."]);
            runGit(repo, ["commit", "-m", "add email index to schema and migration"]);

            // Commit 3: schema.js + migration.js (shared #3)
            writeFileSync(join(repo, "src", "schema.js"), "export const v = 3;\n");
            writeFileSync(join(repo, "src", "migration.js"), "export const m = 3;\n");
            runGit(repo, ["add", "."]);
            runGit(repo, ["commit", "-m", "add audit columns to schema and migration"]);

            // Commit 4: transport.js with symptom wording NOT present in the code itself
            writeFileSync(join(repo, "src", "transport.js"), "export const DELAY = 30000;\n");
            runGit(repo, ["add", "."]);
            runGit(repo, ["commit", "-m", "fix stale websocket timeout"]);

            // Commit 5: unrelated file
            writeFileSync(join(repo, "src", "banner.js"), "export const TITLE = 'app';\n");
            runGit(repo, ["add", "."]);
            runGit(repo, ["commit", "-m", "add startup banner text"]);

            // Commit 6: bulk commit touching 20 files (MUST be ignored by co-change & commit-history search!)
            for (let i = 0; i < 20; i++) {
                writeFileSync(join(repo, "bulk", `f${i}.js`), `export const x${i} = ${i};\n`);
            }
            writeFileSync(join(repo, "src", "schema.js"), "export const v = 4;\n");
            runGit(repo, ["add", "."]);
            runGit(repo, ["commit", "-m", "bulk reformat all files including websocket style"]);

            // Initial sync
            const s1 = syncGitHistoryIndex(repo, ctxDir);
            assert.equal(s1.available, true);
            assert.equal(s1.cached, false);
            assert.equal(s1.commitsIndexed, 6);
            assert.equal(s1.cochangeEdges, 1, "only (migration.js, schema.js) should pass co-change guardrails");

            // Repeat sync with unchanged HEAD must be an instant no-op
            const t0 = performance.now();
            const s2 = syncGitHistoryIndex(repo, ctxDir);
            const elapsedMs = performance.now() - t0;
            assert.equal(s2.available, true);
            assert.equal(s2.cached, true);
            assert.equal(s2.headSha, s1.headSha);
            assert.equal(s2.cochangeEdges, 1);
            assert.ok(elapsedMs < 50, `expected cached sync to be instant, took ${elapsedMs.toFixed(2)}ms`);

            // Commit-message query finds transport.js from symptom wording not in code, ignoring bulk commit
            const hits = queryGitCommitHistory(ctxDir, "stale websocket timeout");
            assert.ok(hits.length >= 1);
            assert.equal(hits[0].file, "src/transport.js");
            assert.equal(hits[0].matchedCommits[0].subject, "fix stale websocket timeout");
            assert.ok(!hits.some((h) => h.file.startsWith("bulk/")), "bulk megacommit files must be ignored");

            // Co-change partners for src/schema.js returns src/migration.js and ignores all bulk files
            const partners = queryCochangePartners(ctxDir, ["src/schema.js"]);
            assert.equal(partners.length, 1);
            assert.equal(partners[0].file, "src/migration.js");
            assert.equal(partners[0].partnerOf, "src/schema.js");
            assert.equal(partners[0].sharedCommits, 3);
            assert.equal(partners[0].score, 1);

            // recentCommitsForFile returns recent commits touching src/transport.js
            const recent = recentCommitsForFile(ctxDir, "src/transport.js", { limit: 3 });
            assert.equal(recent.length, 1);
            assert.equal(recent[0].subject, "fix stale websocket timeout");

            // inPrefix filters commit-history search results
            assert.equal(queryGitCommitHistory(ctxDir, "stale websocket timeout", { inPrefix: "other" }).length, 0);
            assert.equal(queryGitCommitHistory(ctxDir, "stale websocket timeout", { inPrefix: "src" }).length, 1);

            // Advancing HEAD triggers a fresh resync (cached: false)
            writeFileSync(join(repo, "src", "transport.js"), "export const DELAY = 15000;\n");
            runGit(repo, ["add", "."]);
            runGit(repo, ["commit", "-m", "tune websocket reconnect backoff"]);
            const s3 = syncGitHistoryIndex(repo, ctxDir);
            assert.equal(s3.available, true);
            assert.equal(s3.cached, false);
            assert.equal(s3.commitsIndexed, 7);
            assert.notEqual(s3.headSha, s1.headSha);
            const recentAfter = recentCommitsForFile(ctxDir, "src/transport.js", { limit: 3 });
            assert.equal(recentAfter.length, 2);
            assert.equal(recentAfter[0].subject, "tune websocket reconnect backoff");
        });
    });

    it("returns { available: false } when git repository has fewer than 2 commits", () => {
        withTmpRepo("plexer-w6-onecommit-", (repo) => {
            const ctxDir = contextDirFor(repo);
            runGit(repo, ["init"]);
            runGit(repo, ["config", "user.email", "test@plexer.local"]);
            runGit(repo, ["config", "user.name", "Plexer Test"]);
            writeFileSync(join(repo, "index.js"), "export const x = 1;\n");
            runGit(repo, ["add", "."]);
            runGit(repo, ["commit", "-m", "initial commit"]);

            const res = syncGitHistoryIndex(repo, ctxDir);
            assert.equal(res.available, false);
        });
    });
});
