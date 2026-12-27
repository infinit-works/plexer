import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { buildGraph } from "../../src/graph/build.js";
import { buildFoldedFileView } from "../../src/ask/fold.js";
import { applyMultiFilePatch, applyPlexerPatch } from "../../src/edit/patch.js";
import { applyPlexerRename } from "../../src/edit/rename.js";
import { warmGrammars } from "../../src/graph/grammars.js";
import { recordEditBlastForAgy } from "../../src/hooks/engine/post-tool/edit-blast.js";
import {
    MAX_COMMITS_INDEXED,
    MAX_FILES_PER_COMMIT,
    MIN_COCHANGE_COMMITS,
    MIN_COCHANGE_SCORE,
} from "../../src/util/git-history.js";
import { queryCochangePartners, syncGitHistoryIndex } from "../../src/storage/git-history.js";
import { contextDirFor } from "../../src/util/paths.js";
import { formatRefactorResult, runStructuralRefactor } from "../../src/edit/refactor.js";
import { closeSqliteStores, recordFrictionEvent } from "../../src/storage/sqlite-store.js";
import { readSpans } from "../../src/ask/read-spans.js";
import { computeSymbolPostEditImpact } from "../../src/blast/blast.js";
import { decodeBatchPayload } from "../../src/cli/batch.js";
import { runCli } from "../../src/cli/cli-main.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { collectCoupledEdges, computeInDegree } from "../../src/context/symbol-query.js";
import { WALK_RELATIONS, NON_SCHEMA_ARTIFACT_LINK_RELATIONS } from "../../src/util/graph-types.js";
import { formatGrepResult } from "../../src/search/grep-cli.js";
import { runPruneDead } from "../../src/edit/refactor/prune-dead.js";
import { runSplitFile } from "../../src/edit/refactor/split-file.js";
import { moveFileOrDirAsync } from "../../src/edit/move.js";
import { symlinkSync } from "node:fs";
import { runImpactTests } from "../../src/test-runner/impact-test.js";
import { writeFiles } from "../helpers/fixture.js";
import { initGitCommit, makeTrackedTempDir } from "../helpers/git-fixture.js";

describe("refactor: AST fold edits", () => {
    describe("AST-Folded View, AST-Guarded Patch/Rename, and PostToolUse Syntax Guard", () => {
        it("AST-folds large files with verbatim focused symbols and 1-line folded sibling signatures", async () => {
            const repo = mkdtempSync(join(tmpdir(), "plexer-fold-"));
            try {
                mkdirSync(join(repo, "src"), { recursive: true });
                const lines = ['import { ok } from "node:assert";', ""];
                for (let i = 1; i <= 15; i++) {
                    lines.push(`export function helperFn${i}(x) {`);
                    for (let k = 0; k < 12; k++) lines.push(`  const v${k} = x + ${k};`);
                    lines.push("  return v0;\n}\n");
                }
                lines.push("export function targetCompute(a, b) {\n  return a * 10 + b;\n}\n");
                writeFileSync(join(repo, "src", "big.js"), lines.join("\n"), "utf8");
                await buildGraph(repo, { force: true });

                const folded = buildFoldedFileView(repo, "src/big.js", { focus: ["targetCompute"] });
                assert.equal(folded.error, undefined);
                assert.ok(folded.foldedCount >= 14, `Expected >=14 folded siblings, got ${folded.foldedCount}`);
                assert.ok(folded.savingsPct >= 60, `Expected >=60% savings, got ${folded.savingsPct}%`);
                assert.match(folded.text, /return a \* 10 \+ b;/, "Focused function body must be verbatim");
                assert.match(folded.text, /helperFn1\(x\).*\[folded/, "Sibling function must be folded to 1 line");
                assert.doesNotMatch(folded.text, /const v11 = x \+ 11;/, "Sibling function body must not be expanded");
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("patches symbols & ranges cleanly while rejecting syntax-breaking edits via Tree-sitter AST guard", async () => {
            const repo = mkdtempSync(join(tmpdir(), "plexer-patch-"));
            try {
                mkdirSync(join(repo, "src"), { recursive: true });
                const file = join(repo, "src", "calc.js");
                writeFileSync(
                    file,
                    "export function addTax(amount) {\n    return amount * 1.1;\n}\n\nexport function formatTotal(v) {\n    return `$${v}`;\n}\n",
                    "utf8",
                );
                await buildGraph(repo, { force: true });

                // Broken syntax MUST be rejected before writing
                const bad = await applyPlexerPatch(repo, "src/calc.js:addTax", {
                    body: "export function addTax(amount) {\n    return (((amount * 1.2;\n}",
                });
                assert.equal(bad.ok, false);
                assert.match(bad.error, /AST syntax guard rejected/);
                assert.match(
                    readFileSync(file, "utf8"),
                    /amount \* 1\.1/,
                    "Original file must remain untouched on guard reject",
                );

                // Valid symbol patch succeeds without duplicating Target
                const good = await applyPlexerPatch(repo, "src/calc.js:addTax", {
                    body: "export function addTax(amount) {\n    return amount * 1.15;\n}",
                });
                assert.equal(good.ok, true);
                assert.match(readFileSync(file, "utf8"), /amount \* 1\.15/);
                assert.match(readFileSync(file, "utf8"), /formatTotal/);
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("performs graph-guided AST multi-file symbol rename skipping strings & comments", async () => {
            const repo = mkdtempSync(join(tmpdir(), "plexer-rename-"));
            try {
                mkdirSync(join(repo, "src"), { recursive: true });
                writeFileSync(
                    join(repo, "src", "core.js"),
                    '// computeFee stays untouched in comments\nexport function computeFee(x) {\n  const label = "computeFee";\n  return x * 2;\n}\n',
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src", "caller.js"),
                    'import { computeFee } from "./core.js";\nexport function bill(v) {\n  return computeFee(v) + 1;\n}\n',
                    "utf8",
                );
                await buildGraph(repo, { force: true });

                const dry = await applyPlexerRename(repo, "computeFee", "calculateClearingFee", { dryRun: true });
                assert.equal(dry.ok, true);
                assert.equal(dry.filesChanged, 2);
                assert.match(readFileSync(join(repo, "src", "core.js"), "utf8"), /export function computeFee/);

                const live = await applyPlexerRename(repo, "computeFee", "calculateClearingFee");
                assert.equal(live.ok, true);
                assert.equal(live.filesChanged, 2);
                const coreAfter = readFileSync(join(repo, "src", "core.js"), "utf8");
                const callerAfter = readFileSync(join(repo, "src", "caller.js"), "utf8");
                assert.match(coreAfter, /export function calculateClearingFee/);
                assert.match(coreAfter, /\/\/ computeFee stays untouched in comments/, "Comment must NOT be renamed");
                assert.match(coreAfter, /const label = "computeFee";/, "String literal must NOT be renamed");
                assert.match(callerAfter, /import \{ calculateClearingFee \} from/);
                assert.match(callerAfter, /return calculateClearingFee\(v\) \+ 1;/);
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("stages a PostToolUse syntax guard advisory immediately when an edit introduces a parse error", async () => {
            const repo = mkdtempSync(join(tmpdir(), "plexer-postguard-"));
            try {
                mkdirSync(join(repo, "src"), { recursive: true });
                const file = join(repo, "src", "broken.js");
                writeFileSync(file, "export function ok() { return 1; }\n", "utf8");
                await buildGraph(repo, { force: true });
                await warmGrammars([file]);

                // Write broken JS syntax and trigger PostToolUse recordEditBlastForAgy
                writeFileSync(file, "export function ok( { return (((1; }\n", "utf8");
                const agyState = { seenSpans: {}, emittedBlastFiles: [] };
                recordEditBlastForAgy([repo], repo, file, agyState, {});
                assert.match(agyState.pendingAdvisory || "", /syntax guard: src\/broken\.js:L\d+ \d+ parse errors?/);

                // Respects kill-switch
                const agyStateOff = { seenSpans: {}, emittedBlastFiles: [] };
                recordEditBlastForAgy([repo], repo, file, agyStateOff, { envFlags: { noSyntaxGuard: true } });
                assert.equal(agyStateOff.pendingAdvisory, undefined);
            } finally {
                rmSync(repo, { recursive: true, force: true });
            }
        });
    });
});

describe("refactor: structural refactors and git", () => {
    async function withTmpRepoAsync(prefix, fn) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        try {
            return await fn(dir);
        } finally {
            try {
                closeSqliteStores(contextDirFor(dir));
            } catch {
                /* ignore */
            }
            rmSync(dir, { recursive: true, force: true });
        }
    }

    function withTmpRepo(prefix, fn) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        try {
            return fn(dir);
        } finally {
            try {
                closeSqliteStores(contextDirFor(dir));
            } catch {
                /* ignore */
            }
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
                assert.ok(
                    dry.warnings.some((w) => /spread/i.test(w)),
                    "expected spread-call warning",
                );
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
                const dry = await runStructuralRefactor(repo, "extract", [
                    "src/invoice.js:L3-L7",
                    "computeDiscountedSubtotal",
                ]);
                assert.equal(dry.ok, true);
                assert.equal(dry.dryRun, true);
                assert.deepEqual(dry.params, ["items", "discount"]);
                assert.deepEqual(dry.outputs, ["discounted"]);
                assert.equal(readFileSync(filePath, "utf8"), orig);

                // Apply and dynamically import to verify exact runtime behavior
                const res = await runStructuralRefactor(
                    repo,
                    "extract",
                    ["src/invoice.js:L3-L7", "computeDiscountedSubtotal"],
                    {
                        apply: true,
                    },
                );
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
                    'const PREFIX = "[kit]";',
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

                assert.match(
                    nextMono,
                    /export const PREFIX = "\[kit\]";/,
                    "shared internal dependency exported cleanly",
                );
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

                const dstMod = await import(
                    `${pathToFileURL(join(repo, "src", "mixed-extracted.js")).href}?t=${Date.now()}`
                );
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
                writeFileSync(
                    aliasCallerPath,
                    'import { area as calcArea } from "./lib.js";\nexport const r1 = () => calcArea(3, 4);\n',
                    "utf8",
                );
                writeFileSync(
                    nsCallerPath,
                    'import * as lib from "./lib.js";\nexport const r2 = () => lib.area(5, 6);\n',
                    "utf8",
                );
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
                writeFileSync(
                    join(repo, "package.json"),
                    JSON.stringify({ type: "module", scripts: { test: "node --test" } }),
                    "utf8",
                );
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
                assert.equal(
                    readFileSync(libPath, "utf8"),
                    beforeBreak,
                    "rollbackOnFail must restore exact original file",
                );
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
                assert.match(
                    dstText,
                    /import \{ FACTOR \} from "\.\.\/const\.js";/,
                    "relative import rewritten for nested destination dir",
                );
                const callerText = readFileSync(join(repo, "src", "cjs-caller.cjs"), "utf8");
                assert.match(callerText, /const \{ keep \} = require\("\.\/ops\.js"\);/);
                assert.match(callerText, /const \{ moved \} = require\("\.\/sub\/moved\.js"\);/);
            });
        });
    });

    describe("Wave 6 Track #6: Git Co-Change Index (src/storage/git-history.js)", () => {
        it("exports expected guardrails and cleanly no-ops on gitless directories", () => {
            assert.equal(MAX_COMMITS_INDEXED, 500);
            assert.equal(MAX_FILES_PER_COMMIT, 15);
            assert.equal(MIN_COCHANGE_COMMITS, 3);
            assert.equal(MIN_COCHANGE_SCORE, 0.25);

            withTmpRepo("plexer-w6-nogit-", (dir) => {
                const ctxDir = contextDirFor(dir);
                const syncRes = syncGitHistoryIndex(dir, ctxDir);
                assert.equal(syncRes.available, false);
                assert.deepEqual(queryCochangePartners(ctxDir, ["src/schema.js"]), []);
            });
        });

        it("indexes commits & co-change in SQLite, ignores 20-file bulk commits, and is instant/idempotent on repeat sync", () => {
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

                // Commit 4: transport.js
                writeFileSync(join(repo, "src", "transport.js"), "export const DELAY = 30000;\n");
                runGit(repo, ["add", "."]);
                runGit(repo, ["commit", "-m", "fix stale websocket timeout"]);

                // Commit 5: unrelated file
                writeFileSync(join(repo, "src", "banner.js"), "export const TITLE = 'app';\n");
                runGit(repo, ["add", "."]);
                runGit(repo, ["commit", "-m", "add startup banner text"]);

                // Commit 6: bulk commit touching 20 files (MUST be ignored by co-change!)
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
                assert.ok(
                    elapsedMs < 500,
                    `expected cached sync to stay fast (<500ms under load), took ${elapsedMs.toFixed(2)}ms`,
                );

                // Co-change partners for src/schema.js returns src/migration.js and ignores all bulk files
                const partners = queryCochangePartners(ctxDir, ["src/schema.js"]);
                assert.equal(partners.length, 1);
                assert.equal(partners[0].partner, "src/migration.js");
                assert.equal(partners[0].source, "src/schema.js");
                assert.equal(partners[0].coCommits, 3);
                assert.equal(partners[0].couplingRatio, 1);

                // Advancing HEAD triggers a fresh resync (cached: false)
                writeFileSync(join(repo, "src", "transport.js"), "export const DELAY = 15000;\n");
                runGit(repo, ["add", "."]);
                runGit(repo, ["commit", "-m", "tune websocket reconnect backoff"]);
                const s3 = syncGitHistoryIndex(repo, ctxDir);
                assert.equal(s3.available, true);
                assert.equal(s3.cached, false);
                assert.equal(s3.commitsIndexed, 7);
                assert.notEqual(s3.headSha, s1.headSha);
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
});

describe("refactor: rename via MCP", () => {
    test("member rename does not corrupt unrelated chained receivers like this.rl.close()", async (t) => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-member-rename-"));
        t.after(() => rmSync(repo, { recursive: true, force: true }));
        mkdirSync(join(repo, "src"), { recursive: true });
        const sample = [
            "export class Client {",
            "    constructor(rl) {",
            "        this.rl = rl;",
            '        this.rl.once("end", () => {',
            "            this.rl.close();",
            "        });",
            "    }",
            "    close() {",
            "        this.rl.close();",
            "        return true;",
            "    }",
            "}",
            "export function shutdown(c) {",
            "    return c.close();",
            "}",
            "",
        ].join("\n");
        writeFileSync(join(repo, "src", "client.js"), sample);
        await buildGraph(repo);

        const res = await applyPlexerRename(repo, "src/client.js:Client.close", "finishClient", { dryRun: false });
        assert.equal(res.ok, true, res.error);
        const updated = readFileSync(join(repo, "src", "client.js"), "utf8");
        assert.match(updated, /finishClient\(\) \{/);
        assert.match(updated, /return c\.finishClient\(\);/);
        assert.equal(
            (updated.match(/this\.rl\.close\(\);/g) ?? []).length,
            2,
            "both this.rl.close() calls must remain intact",
        );
        assert.equal((updated.match(/this\.rl\.finishClient/g) ?? []).length, 0);
    });

    test("applyPlexerPatch and applyMultiFilePatch resolve live symbol spans even when graph is stale", async (t) => {
        const repo = mkdtempSync(join(tmpdir(), "plexer-stale-patch-"));
        t.after(() => rmSync(repo, { recursive: true, force: true }));
        mkdirSync(join(repo, "src"), { recursive: true });
        const filePath = join(repo, "src", "calc.js");
        writeFileSync(
            filePath,
            [
                "export function alpha() { return 1; }",
                "export function targetFn(x) {",
                "    return x + 1;",
                "}",
                "",
            ].join("\n"),
        );
        await buildGraph(repo);

        // Externally shift targetFn down by 10 lines WITHOUT rebuilding the graph
        const shifted = [
            ...Array.from({ length: 10 }, (_, i) => `// padding line ${i + 1}`),
            "export function alpha() { return 1; }",
            "export function targetFn(x) {",
            "    return x + 1;",
            "}",
            "",
        ].join("\n");
        writeFileSync(filePath, shifted);

        const single = await applyPlexerPatch(repo, "src/calc.js:targetFn", {
            body: "export function targetFn(x) {\n    return x * 2;\n}",
            noRefresh: true,
        });
        assert.equal(single.ok, true, single.error);
        assert.equal(single.oldSpan, "L12-L14");
        const afterSingle = readFileSync(filePath, "utf8");
        assert.match(
            afterSingle,
            /\/\/ padding line 10\nexport function alpha\(\) \{ return 1; \}\nexport function targetFn\(x\) \{\n    return x \* 2;\n\}/,
        );

        // Shift again and verify applyMultiFilePatch also uses live AST spans
        writeFileSync(filePath, `// extra header\n// extra header 2\n${afterSingle}`);
        const multi = await applyMultiFilePatch(
            repo,
            [{ target: "src/calc.js:alpha", body: "export function alpha() { return 42; }" }],
            { noRefresh: true },
        );
        assert.equal(multi.ok, true, multi.error);
        const afterMulti = readFileSync(filePath, "utf8");
        assert.match(afterMulti, /export function alpha\(\) \{ return 42; \}/);
        assert.match(afterMulti, /return x \* 2;/);
    });
});

describe("refactor: CLI edit commands", () => {
    async function withTmpRepoAsync(prefix, fn) {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        try {
            return await fn(dir);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }

    async function runCliCaptured(argv, opts = {}) {
        let stdout = "";
        let stderr = "";
        let exitCode = 0;
        try {
            await runCli(["node", "plexer", ...argv], {
                isCaptured: true,
                cwd: opts.cwd ?? process.cwd(),
                sessionId: opts.sessionId ?? null,
                sessionCache: opts.sessionCache ?? null,
                stdinText: opts.stdinText ?? null,
                writeOut: (s) => {
                    stdout += String(s ?? "");
                },
                writeErr: (s) => {
                    stderr += String(s ?? "");
                },
                exit: (c) => {
                    exitCode = Number(c) || 0;
                    throw Object.assign(new Error(`cli-exit-${exitCode}`), { isCliExit: true });
                },
            });
        } catch (err) {
            if (!err?.isCliExit) throw err;
        }
        return { stdout, stderr, exitCode };
    }

    describe("Wave 2: Zero-dep CLI, read-spans, symbol-query, rename/move, and symbol blast", () => {
        it("Task 1a: unifies read & view syntax (L1-L2, 1-2, :symbol, --fold, --skeleton, --full/--raw, --limit, --max-bytes)", async () => {
            await withTmpRepoAsync("plexer-w2-readview-", async (repo) => {
                mkdirSync(join(repo, "src"), { recursive: true });
                writeFileSync(
                    join(repo, "src", "math.js"),
                    [
                        "export function alphaStep(x) {",
                        "    const a = x + 1;",
                        "    const b = a * 2;",
                        "    return b;",
                        "}",
                        "export function betaStep(y) {",
                        "    const c = y - 1;",
                        "    const d = c + 10;",
                        "    return d;",
                        "}",
                    ].join("\n") + "\n",
                    "utf8",
                );
                await buildGraph(repo, { force: true });

                for (const cmd of ["read", "view"]) {
                    const rRangeL = await runCliCaptured([cmd, "src/math.js:L1-L4"], { cwd: repo });
                    assert.equal(rRangeL.exitCode, 0, `${cmd} L1-L4 failed: ${rRangeL.stderr}`);
                    assert.match(rRangeL.stdout, /1: export function alphaStep/);

                    const rRangeNum = await runCliCaptured([cmd, "src/math.js:6-9"], { cwd: repo });
                    assert.equal(rRangeNum.exitCode, 0, `${cmd} 6-9 failed: ${rRangeNum.stderr}`);
                    assert.match(rRangeNum.stdout, /6: export function betaStep/);

                    const rSym = await runCliCaptured([cmd, "src/math.js:betaStep", "--raw", "--limit", "2"], {
                        cwd: repo,
                    });
                    assert.equal(rSym.exitCode, 0, `${cmd} :sym --raw --limit failed: ${rSym.stderr}`);
                    assert.match(rSym.stdout, /6: export function betaStep/);
                    assert.equal(rSym.stdout.includes("8:     const d"), false, "--limit 2 must cap lines");

                    const rFold = await runCliCaptured([cmd, "src/math.js:betaStep", "--fold"], { cwd: repo });
                    assert.equal(rFold.exitCode, 0, `${cmd} --fold failed: ${rFold.stderr}`);
                    assert.match(rFold.stdout, /betaStep/);

                    const rSkel = await runCliCaptured([cmd, "src/math.js", "--skeleton"], { cwd: repo });
                    assert.equal(rSkel.exitCode, 0, `${cmd} --skeleton failed: ${rSkel.stderr}`);
                    assert.match(rSkel.stdout, /alphaStep/);
                    assert.match(rSkel.stdout, /betaStep/);

                    const rMaxBytes = await runCliCaptured([cmd, "src/math.js:1-10", "--max-bytes", "220"], {
                        cwd: repo,
                    });
                    assert.equal(rMaxBytes.exitCode, 0, `${cmd} --max-bytes failed: ${rMaxBytes.stderr}`);
                    assert.ok(Buffer.byteLength(rMaxBytes.stdout, "utf8") <= 600);
                }
            });
        });

        it("Task 1b: batch accepts inline ;;, --stdin/newlines/comments, and JSON object/array payloads", async () => {
            const objDecoded = decodeBatchPayload([
                JSON.stringify([
                    { op: "read", target: "src/a.js:1-5", full: true },
                    { cmd: "grep", args: ["needle", "--in", "src/a", "src/b"] },
                ]),
            ]);
            assert.deepEqual(objDecoded, [
                ["read", "src/a.js:1-5", "--full"],
                ["grep", "needle", "--in", "src/a", "src/b"],
            ]);

            const nlDecoded = decodeBatchPayload([], {
                stdinText: "# comment\nplexer read src/a.js:1-3\ngrep needle --in src\n",
            });
            assert.deepEqual(nlDecoded, [
                ["read", "src/a.js:1-3"],
                ["grep", "needle", "--in", "src"],
            ]);

            await withTmpRepoAsync("plexer-w2-batch-", async (repo) => {
                mkdirSync(join(repo, "src"), { recursive: true });
                writeFileSync(join(repo, "src", "item.js"), "export function batchTargetFn() { return 7; }\n", "utf8");
                await buildGraph(repo, { force: true });

                const resObj = await runCliCaptured(
                    [
                        "batch",
                        JSON.stringify([
                            { op: "read", target: "src/item.js:1-1" },
                            { cmd: "grep", args: ["batchTargetFn"] },
                        ]),
                    ],
                    { cwd: repo },
                );
                assert.equal(resObj.exitCode, 0, resObj.stderr);
                assert.match(resObj.stdout, /batchTargetFn/);

                const resStdin = await runCliCaptured(["batch", "--stdin"], {
                    cwd: repo,
                    stdinText: "read src/item.js:1-1\ngrep batchTargetFn --fixed\n",
                });
                assert.equal(resStdin.exitCode, 0, resStdin.stderr);
                assert.match(resStdin.stdout, /1: export function batchTargetFn/);
            });
        });

        it("Task 1c: grep handles variadic --in, prints [context trimmed] honestly, and skips huge/binary files", async () => {
            await withTmpRepoAsync("plexer-w2-grep-", async (repo) => {
                mkdirSync(join(repo, "src", "a"), { recursive: true });
                mkdirSync(join(repo, "src", "b"), { recursive: true });
                mkdirSync(join(repo, "src", "c"), { recursive: true });
                writeFileSync(
                    join(repo, "src", "a", "one.js"),
                    "export function alpha() { return 'sharedTok'; }\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src", "b", "two.js"),
                    "export function beta() { return 'sharedTok'; }\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src", "c", "three.js"),
                    "export function gamma() { return 'sharedTok'; }\n",
                    "utf8",
                );
                writeFileSync(join(repo, "src", "a", "huge.js"), "// sharedTok\n" + "x".repeat(600 * 1024), "utf8");
                await buildGraph(repo, { force: true });

                // Pattern before variadic --in
                const g1 = await runCliCaptured(["grep", "sharedTok", "--in", "src/a", "src/b"], { cwd: repo });
                assert.equal(g1.exitCode, 0, g1.stderr);
                assert.match(g1.stdout, /src\/a\/one\.js/);
                assert.match(g1.stdout, /src\/b\/two\.js/);
                assert.equal(g1.stdout.includes("src/c/three.js"), false, "src/c must be excluded");
                assert.equal(g1.stdout.includes("huge.js"), false, ">512KB file must be skipped by default");

                // Variadic --in BEFORE pattern (must NOT consume src/b as pattern!)
                const g2 = await runCliCaptured(["grep", "--in", "src/a", "src/b", "sharedTok"], { cwd: repo });
                assert.equal(g2.exitCode, 0, g2.stderr);
                assert.match(g2.stdout, /src\/a\/one\.js/);
                assert.match(g2.stdout, /src\/b\/two\.js/);
                assert.equal(g2.stderr.includes("no hits"), false, "src/b must not be treated as a pattern");

                // Honest [context trimmed] marker when context groups are trimmed
                const trimmedOut = formatGrepResult(
                    {
                        pattern: "hit",
                        filesSearched: 2,
                        totalHits: 2,
                        truncated: { files: 0, hits: 0 },
                        groups: [
                            {
                                symbol: { name: "fnA", kind: "function", path: "src/a.js", span: "L1-L5" },
                                path: "src/a.js",
                                inDegree: 2,
                                hits: [{ line: 2, text: "hit 1" }],
                                omittedHits: 0,
                                contextBlocks: [
                                    {
                                        start: 1,
                                        end: 4,
                                        lines: [
                                            { line: 1, text: "line 1" },
                                            { line: 2, text: "hit 1" },
                                        ],
                                    },
                                ],
                            },
                            {
                                symbol: { name: "fnB", kind: "function", path: "src/b.js", span: "L1-L5" },
                                path: "src/b.js",
                                inDegree: 1,
                                hits: [{ line: 2, text: "hit 2" }],
                                omittedHits: 0,
                                contextBlocks: [
                                    {
                                        start: 1,
                                        end: 4,
                                        lines: [
                                            { line: 1, text: "line 1" },
                                            { line: 2, text: "hit 2" },
                                        ],
                                    },
                                ],
                            },
                        ],
                    },
                    { explicitContext: true, context: 2, contextCapBytes: 10 },
                );
                assert.match(trimmedOut, /\[context trimmed\]/);
            });
        });

        it("Task 1d & 3: callers excludes interface_dispatch unless --all, supports --limit & variadic --in, and symbol-query wires dynamic_load & mount_link", async () => {
            assert.equal(WALK_RELATIONS.has("dynamic_load"), true);
            assert.equal(NON_SCHEMA_ARTIFACT_LINK_RELATIONS.has("mount_link"), true);

            const synthGraph = {
                nodes: [
                    { id: "src/target.js#run", name: "run", kind: "function", path: "src/target.js", span: "L1-L3" },
                    {
                        id: "src/real.js#callerA",
                        name: "callerA",
                        kind: "function",
                        path: "src/real.js",
                        span: "L1-L3",
                    },
                    { id: "src/cha.js#callerB", name: "callerB", kind: "function", path: "src/cha.js", span: "L1-L3" },
                    { id: "src/loader.js", name: "loader.js", kind: "file", path: "src/loader.js", span: "L1-L3" },
                    {
                        id: "index.html",
                        name: "index.html",
                        kind: "html",
                        path: "index.html",
                        artifact: true,
                        span: "L1-L3",
                    },
                ],
                edges: [
                    {
                        source: "src/real.js#callerA",
                        target: "src/target.js#run",
                        relation: "calls",
                        confidence: "extracted",
                    },
                    {
                        source: "src/cha.js#callerB",
                        target: "src/target.js#run",
                        relation: "calls",
                        confidence: "interface_dispatch",
                    },
                    {
                        source: "src/loader.js",
                        target: "src/target.js#run",
                        relation: "dynamic_load",
                        confidence: "extracted",
                    },
                    {
                        source: "index.html",
                        target: "src/target.js#run",
                        relation: "mount_link",
                        confidence: "extracted",
                    },
                ],
            };

            const degDefault = computeInDegree(synthGraph);
            assert.equal(
                degDefault.get("src/target.js#run"),
                2,
                "calls + dynamic_load counted; interface_dispatch excluded by default",
            );
            const degAll = computeInDegree(synthGraph, { includeInterfaceDispatch: true });
            assert.equal(degAll.get("src/target.js#run"), 3);

            const coupledDefault = collectCoupledEdges(synthGraph, ["src/target.js#run"]);
            assert.equal(
                coupledDefault.some((e) => e.relation === "dynamic_load"),
                true,
            );
            assert.equal(
                coupledDefault.some((e) => e.relation === "mount_link"),
                true,
            );
            assert.equal(
                coupledDefault.some((e) => e.confidence === "interface_dispatch"),
                false,
            );

            await withTmpRepoAsync("plexer-w2-callers-", async (repo) => {
                mkdirSync(join(repo, "src", "pkgA"), { recursive: true });
                mkdirSync(join(repo, "src", "pkgB"), { recursive: true });
                writeFileSync(
                    join(repo, "src", "pkgA", "iface.ts"),
                    [
                        "export interface Runner { execTask(n: number): number; }",
                        "export class AlphaRunner implements Runner { execTask(n: number): number { return n + 1; } }",
                        "export class BetaRunner implements Runner { execTask(n: number): number { return n + 2; } }",
                        "export function callDirect(): number { const a = new AlphaRunner(); return a.execTask(1); }",
                        "export function callViaIface(r: Runner): number { return r.execTask(2); }",
                    ].join("\n") + "\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src", "pkgB", "extra.ts"),
                    "import { AlphaRunner } from '../pkgA/iface';\nexport function bUse() { return new AlphaRunner().execTask(3); }\n",
                    "utf8",
                );
                await buildGraph(repo, { force: true });

                const defaultCallers = await runCliCaptured(["callers", "BetaRunner.execTask", "--json"], {
                    cwd: repo,
                });
                assert.equal(defaultCallers.exitCode, 0, defaultCallers.stderr);
                const parsedDefault = JSON.parse(defaultCallers.stdout);
                assert.equal(
                    parsedDefault.matches[0].hits.some((h) => h.name === "callViaIface"),
                    false,
                    "interface_dispatch must be excluded by default",
                );

                const allCallers = await runCliCaptured(["callers", "BetaRunner.execTask", "--all", "--json"], {
                    cwd: repo,
                });
                assert.equal(allCallers.exitCode, 0, allCallers.stderr);
                const parsedAll = JSON.parse(allCallers.stdout);
                assert.equal(
                    parsedAll.matches[0].hits.some((h) => h.name === "callViaIface"),
                    true,
                    "--all must include interface_dispatch callers",
                );

                const limited = await runCliCaptured(
                    ["callers", "AlphaRunner.execTask", "--limit", "1", "--in", "src/pkgA", "src/pkgB", "--json"],
                    { cwd: repo },
                );
                assert.equal(limited.exitCode, 0, limited.stderr);
                const parsedLim = JSON.parse(limited.stdout);
                assert.ok(parsedLim.matches[0].hits.length <= 1);
            });
        });

        it("Task 1e & 1f: map scopes to [path] and status reports worktree, daemon, counts, and --friction", async () => {
            await withTmpRepoAsync("plexer-w2-map-status-", async (repo) => {
                execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
                execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo, stdio: "ignore" });
                execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
                mkdirSync(join(repo, "src", "subA"), { recursive: true });
                mkdirSync(join(repo, "src", "subB"), { recursive: true });
                writeFileSync(join(repo, "src", "subA", "a.js"), "export function subAFn() { return 1; }\n", "utf8");
                writeFileSync(
                    join(repo, "src", "subB", "b.js"),
                    "import { subAFn } from '../subA/a.js'; export function subBFn() { return subAFn(); }\n",
                    "utf8",
                );
                execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
                execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

                await buildGraph(repo, { force: true });

                const mapScoped = await runCliCaptured(["map", "src/subA", "--json"], { cwd: repo });
                assert.equal(mapScoped.exitCode, 0, mapScoped.stderr);
                const mapObj = JSON.parse(mapScoped.stdout);
                assert.equal(mapObj.scope, "src/subA");
                assert.ok(mapObj.dirs.every((d) => d.path.startsWith("src/subA")));

                const ctxDir = contextDirFor(repo);
                recordFrictionEvent(ctxDir, {
                    kind: "cli_error",
                    command: "grep bad",
                    durationMs: 42,
                    detail: "exit=1",
                });
                const stRes = await runCliCaptured(["status", "--friction", "--json"], { cwd: repo });
                assert.equal(stRes.exitCode, 0, stRes.stderr);
                const st = JSON.parse(stRes.stdout);
                assert.equal(st.worktree.isWorktree, false);
                assert.ok(st.counts.codeFiles >= 2);
                assert.ok(st.graphVersion >= 1);
                assert.equal(st.friction.length, 1);
                assert.equal(st.friction[0].kind, "cli_error");
            });
        });

        it("Task 2: never blocks explicit read/view calls with [seen: ...; --full] unless allowSeenStub === true", async () => {
            await withTmpRepoAsync("plexer-w2-seen-", async (repo) => {
                mkdirSync(join(repo, "src"), { recursive: true });
                const lines =
                    Array.from({ length: 30 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join("\n") + "\n";
                writeFileSync(join(repo, "src", "big.js"), lines, "utf8");
                await buildGraph(repo, { force: true });

                // Direct readSpans must NOT stub explicit read even when seenSpans covers 1-30
                const explicitRes = readSpans(repo, ["src/big.js:L1-L25"], {
                    seenSpans: { "src/big.js": [[1, 30]] },
                });
                assert.equal(explicitRes.blocks[0].alreadySeen, undefined);
                assert.match(explicitRes.blocks[0].code, /1: export const line_1/);

                // Internal opt-in allowSeenStub: true still deduplicates
                const stubRes = readSpans(repo, ["src/big.js:L1-L25"], {
                    seenSpans: { "src/big.js": [[1, 30]] },
                    allowSeenStub: true,
                });
                assert.equal(stubRes.blocks[0].alreadySeen, true);
                assert.match(stubRes.blocks[0].code, /\[seen: src\/big\.js:L1-L25/);

                // CLI read & view with --session twice must NEVER return [seen:]
                const sid = `explicit-read-${Date.now()}`;
                const sessionCache = new Map();
                const r1 = await runCliCaptured(["--session", sid, "read", "src/big.js:L1-L25"], {
                    cwd: repo,
                    sessionId: sid,
                    sessionCache,
                });
                assert.equal(r1.exitCode, 0);
                const r2 = await runCliCaptured(["--session", sid, "read", "src/big.js:L1-L25"], {
                    cwd: repo,
                    sessionId: sid,
                    sessionCache,
                });
                assert.equal(r2.exitCode, 0);
                assert.equal(r2.stdout.includes("[seen:"), false);
                assert.match(r2.stdout, /1: export const line_1/);
            });
        });

        it("Task 4: rename rejects ambiguous bare names with candidates, scopes <file:symbol> strictly, and top-level move updates code + artifact links", async () => {
            await withTmpRepoAsync("plexer-w2-rename-move-", async (repo) => {
                mkdirSync(join(repo, "src"), { recursive: true });
                mkdirSync(join(repo, "test"), { recursive: true });
                mkdirSync(join(repo, ".github", "workflows"), { recursive: true });

                writeFileSync(
                    join(repo, "src", "first.js"),
                    "export function computeHash(v) { return String(v).length; }\nexport function otherHelper() { return 1; }\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src", "second.js"),
                    "export function computeHash(v) { return Number(v) + 1; }\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src", "consumer.js"),
                    "import { computeHash } from './first.js';\nexport function run() { return computeHash('abc'); }\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src", "other-importer.js"),
                    "import { otherHelper } from './first.js';\nexport function unrelatedLocal() { const computeHash = 42; return computeHash + otherHelper(); }\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "test", "unrelated.test.js"),
                    "function computeHash(x) { return x; }\ncomputeHash(1);\n",
                    "utf8",
                );
                writeFileSync(join(repo, "README.md"), "See [first](src/first.js) and `src/first.js:L1-L1`.\n", "utf8");
                writeFileSync(
                    join(repo, "package.json"),
                    JSON.stringify({ name: "demo", main: "src/first.js" }, null, 2) + "\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, ".github", "workflows", "ci.yml"),
                    "jobs:\n  test:\n    steps:\n      - run: node src/first.js\n",
                    "utf8",
                );

                await buildGraph(repo, { force: true });

                // Bare ambiguous name must error with candidates
                const ambig = await applyPlexerRename(repo, "computeHash", "hashValue");
                assert.equal(ambig.ok, false);
                assert.equal(ambig.ambiguous, true);
                assert.equal(ambig.candidates.length, 3);
                assert.match(ambig.error, /src\/first\.js/);
                assert.match(ambig.error, /src\/second\.js/);
                assert.match(ambig.error, /test\/unrelated\.test\.js/);

                // Contract A: `health` subcommand forwards raw sub-argv to src/health/cli.js
                const healthHelp = await runCliCaptured(["health", "--help"], { cwd: repo });
                assert.equal(healthHelp.exitCode, 0, healthHelp.stderr);
                assert.match(healthHelp.stdout, /Usage: plexer health/);

                // Qualified <file:symbol> renames strictly first.js + consumer.js, leaving second.js & unrelated test untouched
                const dryRen = await applyPlexerRename(repo, "src/first.js:computeHash", "hashFirst", { dryRun: true });
                assert.equal(dryRen.ok, true, dryRen.error);
                assert.equal(dryRen.filesChanged, 2);
                assert.match(readFileSync(join(repo, "src", "first.js"), "utf8"), /computeHash/);

                const liveRen = await applyPlexerRename(repo, "src/first.js:computeHash", "hashFirst");
                assert.equal(liveRen.ok, true, liveRen.error);
                assert.equal(liveRen.filesChanged, 2);
                assert.match(readFileSync(join(repo, "src", "first.js"), "utf8"), /export function hashFirst/);
                assert.match(readFileSync(join(repo, "src", "consumer.js"), "utf8"), /hashFirst/);
                assert.match(readFileSync(join(repo, "src", "second.js"), "utf8"), /computeHash/);
                assert.match(readFileSync(join(repo, "src", "other-importer.js"), "utf8"), /const computeHash = 42/);
                assert.match(readFileSync(join(repo, "test", "unrelated.test.js"), "utf8"), /function computeHash/);

                // Top-level plexer move --dry-run and live move (updating imports AND doc/manifest/workflow links)
                const dryMove = await runCliCaptured(
                    ["move", "src/first.js", "src/core/first.js", "--dry-run", "--json"],
                    { cwd: repo },
                );
                assert.equal(dryMove.exitCode, 0, dryMove.stderr);
                assert.equal(existsSync(join(repo, "src", "first.js")), true);

                const liveMove = await runCliCaptured(["move", "src/first.js", "src/core/first.js"], { cwd: repo });
                assert.equal(liveMove.exitCode, 0, liveMove.stderr);
                assert.equal(existsSync(join(repo, "src", "first.js")), false);
                assert.equal(existsSync(join(repo, "src", "core", "first.js")), true);
                assert.match(readFileSync(join(repo, "src", "consumer.js"), "utf8"), /\.\/core\/first\.js/);
                assert.match(readFileSync(join(repo, "README.md"), "utf8"), /src\/core\/first\.js/);
                assert.equal(JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).main, "src/core/first.js");
                assert.match(
                    readFileSync(join(repo, ".github", "workflows", "ci.yml"), "utf8"),
                    /src\/core\/first\.js/,
                );
            });
        });

        it("Task 5 & Contract C: computeSymbolPostEditImpact and plexer blast --file / --diff return callers, tests, and drift links", async () => {
            await withTmpRepoAsync("plexer-w2-blast-", async (repo) => {
                execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
                execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo, stdio: "ignore" });
                execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
                mkdirSync(join(repo, "src", "plugins"), { recursive: true });
                mkdirSync(join(repo, "test"), { recursive: true });

                writeFileSync(
                    join(repo, "src", "plugins", "auth.js"),
                    [
                        "export function verifyAuth(tok) {",
                        "    return tok === 'ok';",
                        "}",
                        "export function helperUnused() {",
                        "    return 0;",
                        "}",
                    ].join("\n") + "\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src", "server.js"),
                    "import { verifyAuth } from './plugins/auth.js';\nexport function handleReq(req) {\n    return verifyAuth(req.token);\n}\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src", "loader.js"),
                    "export async function loadPlugin(name) {\n    return import(`./plugins/${name}.js`);\n}\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "index.html"),
                    '<div data-auth-widget="1"></div>\n<script src="src/plugins/auth.js"></script>\n',
                    "utf8",
                );
                writeFileSync(join(repo, "README.md"), "Auth module lives in [auth](src/plugins/auth.js).\n", "utf8");
                writeFileSync(
                    join(repo, "test", "auth.test.js"),
                    "import { verifyAuth } from '../src/plugins/auth.js';\nverifyAuth('ok');\n",
                    "utf8",
                );
                execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
                execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

                await buildGraph(repo, { force: true });
                const graph = loadGraphCached(contextDirFor(repo));
                const impact = computeSymbolPostEditImpact(graph, repo, {
                    file: "src/plugins/auth.js",
                    diffLines: [{ start: 1, end: 2 }],
                    limit: 5,
                });
                assert.equal(impact.file, "src/plugins/auth.js");
                assert.deepEqual(
                    impact.symbols.map((s) => s.name),
                    ["verifyAuth"],
                );
                assert.equal(
                    impact.callers.some(
                        (c) =>
                            c.symbol === "handleReq" &&
                            c.file === "src/server.js" &&
                            c.line === 3 &&
                            c.snippet.includes("verifyAuth"),
                    ),
                    true,
                );
                assert.equal(impact.tests.includes("test/auth.test.js"), true);
                assert.equal(
                    impact.driftLinks.some((d) => d.target === "README.md" && d.relation === "doc_link"),
                    true,
                );
                assert.equal(
                    impact.driftLinks.some((d) => d.target === "src/loader.js" && d.relation === "dynamic_load"),
                    true,
                );

                const blastFile = await runCliCaptured(["blast", "--file", "src/plugins/auth.js", "--json"], {
                    cwd: repo,
                });
                assert.equal(blastFile.exitCode, 0, blastFile.stderr);
                const bfJson = JSON.parse(blastFile.stdout);
                assert.equal(bfJson.file, "src/plugins/auth.js");
                assert.ok(bfJson.callers.length >= 1);

                // Modify verifyAuth in working tree and test `plexer blast --diff`
                writeFileSync(
                    join(repo, "src", "plugins", "auth.js"),
                    [
                        "export function verifyAuth(tok) {",
                        "    return tok === 'ok-v2';",
                        "}",
                        "export function helperUnused() {",
                        "    return 0;",
                        "}",
                    ].join("\n") + "\n",
                    "utf8",
                );
                const blastDiff = await runCliCaptured(["blast", "--diff"], { cwd: repo });
                assert.equal(blastDiff.exitCode, 0, blastDiff.stderr);
                assert.match(blastDiff.stdout, /verifyAuth/);
                assert.match(blastDiff.stdout, /src\/server\.js:3 · handleReq/);
                assert.match(blastDiff.stdout, /test\/auth\.test\.js/);
            });
        });

        it("VA-001/VS-003/RA-001: prune-dead keeps live default imports, import attributes, and regex literals containing backticks", async () => {
            const repo = mkdtempSync(join(tmpdir(), "plexer-reg-prune-"));
            try {
                mkdirSync(join(repo, "src"), { recursive: true });
                writeFileSync(join(repo, "data.json"), '{"k":1}\n', "utf8");
                writeFileSync(
                    join(repo, "src/x.js"),
                    "export default 1;\nexport const kept = 2;\nexport const unused = 3;\n",
                    "utf8",
                );
                writeFileSync(
                    join(repo, "src/a.js"),
                    'import def, { unused, kept } from "./x.js";\nimport data from "../data.json" with { type: "json" };\nexport const out = () => def + kept + data.k;\nexport const rx = /`/;\n',
                    "utf8",
                );
                await buildGraph(repo, { noGitignore: true, noIgnore: true, quiet: true });
                const res = await runPruneDead(repo, repo, contextDirFor(repo), { apply: true, symbols: ["unused"] });
                assert.equal(res.ok, true);
                assert.equal(
                    readFileSync(join(repo, "src/a.js"), "utf8"),
                    'import def, { kept } from "./x.js";\nimport data from "../data.json" with { type: "json" };\nexport const out = () => def + kept + data.k;\nexport const rx = /`/;\n',
                );
            } finally {
                closeSqliteStores(contextDirFor(repo));
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("VA-002: Python split-file does not copy unrelated imports when local function shadows module root name", async () => {
            const repo = mkdtempSync(join(tmpdir(), "plexer-reg-pysplit-"));
            try {
                mkdirSync(join(repo, "pkg"), { recursive: true });
                writeFileSync(join(repo, "pkg/__init__.py"), "", "utf8");
                writeFileSync(
                    join(repo, "pkg/mod.py"),
                    'from os import path\n\ndef os():\n    return 1\n\ndef keep():\n    return path.join("a", "b")\n',
                    "utf8",
                );
                await buildGraph(repo, { noGitignore: true, noIgnore: true, quiet: true });
                const res = await runSplitFile(repo, repo, contextDirFor(repo), ["pkg/mod.py"], {
                    to: "pkg/os_fn.py",
                    symbols: ["os"],
                    apply: true,
                });
                assert.equal(res.ok, true);
                assert.equal(readFileSync(join(repo, "pkg/os_fn.py"), "utf8"), "def os():\n    return 1\n");
            } finally {
                closeSqliteStores(contextDirFor(repo));
                rmSync(repo, { recursive: true, force: true });
            }
        });

        it("RA-002/RA-003/RA-070: moveFileOrDirAsync blocks .git, sensitive, and symlink paths and rolls back on test failure", async () => {
            const outside = mkdtempSync(join(tmpdir(), "plexer-reg-outside-"));
            const repo = mkdtempSync(join(tmpdir(), "plexer-reg-move-"));
            try {
                writeFileSync(join(outside, "secret.txt"), "TOP_SECRET\n", "utf8");
                mkdirSync(join(repo, "src"), { recursive: true });
                mkdirSync(join(repo, ".git"), { recursive: true });
                writeFileSync(join(repo, ".git/HEAD"), "ref: refs/heads/main\n", "utf8");
                writeFileSync(join(repo, ".env"), "SECRET=1\n", "utf8");
                writeFileSync(join(repo, "src/evil.sh"), "echo hi\n", "utf8");
                writeFileSync(join(repo, "src/a.js"), "export const a = 1;\n", "utf8");
                writeFileSync(
                    join(repo, "src/use.js"),
                    'import { a } from "./a.js";\nexport const b = a + 1;\n',
                    "utf8",
                );
                writeFileSync(
                    join(repo, "package.json"),
                    JSON.stringify({ name: "mv", type: "module", scripts: { test: 'node -e "process.exit(1)"' } }),
                    "utf8",
                );
                symlinkSync(join(outside, "secret.txt"), join(repo, "src/link.js"));
                await buildGraph(repo, { noGitignore: true, noIgnore: true, quiet: true });
                const graph = loadGraphCached(contextDirFor(repo));

                await assert.rejects(
                    () => moveFileOrDirAsync(repo, graph, "src/evil.sh", ".git/hooks/pre-commit", { dryRun: true }),
                    /sensitive, hidden, or \.git/,
                );
                await assert.rejects(
                    () => moveFileOrDirAsync(repo, graph, ".env", "src/public.txt", { dryRun: true }),
                    /sensitive, hidden, or \.git/,
                );
                await assert.rejects(
                    () => moveFileOrDirAsync(repo, graph, "src/a.js", "src/link.js", { dryRun: true }),
                    /symlink/i,
                );
                assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "TOP_SECRET\n");

                const rolled = await moveFileOrDirAsync(repo, graph, "src/a.js", "src/renamed.js", {
                    test: true,
                    testAll: true,
                    rollbackOnFail: true,
                    noRefresh: true,
                });
                assert.equal(rolled.ok, false);
                assert.equal(rolled.rolledBack, true);
                assert.equal(existsSync(join(repo, "src/a.js")), true);
                assert.equal(existsSync(join(repo, "src/renamed.js")), false);
                assert.match(readFileSync(join(repo, "src/use.js"), "utf8"), /\.\/a\.js/);
            } finally {
                closeSqliteStores(contextDirFor(repo));
                rmSync(repo, { recursive: true, force: true });
                rmSync(outside, { recursive: true, force: true });
            }
        });
    });
});

describe("what an edit command says and does", () => {
    const files = {
        "package.json": '{ "type": "module", "scripts": { "test": "node --test" } }\n',
        "src/math.js": "export const add = (a) => a + 1;\n\nexport function other() {\n    return 1;\n}\n",
        "src/use.js": `import { add } from "./math.js";\nexport const first = add(1);\n${"// far apart\n".repeat(40)}export const last = add(2);\n`,
        "src/money.js":
            "export class Purse {\n    total() {\n        return 1;\n    }\n}\n\nexport function total() {\n    return 2;\n}\n",
        "src/helper/tax.js": "export function tax() {\n    return 3;\n}\n",
        "src/helper/tax.test.js":
            'import test from "node:test";\nimport { tax } from "./tax.js";\ntest("tax", () => { tax(); });\n',
        "src/helper/make.js": "export function make() {\n    return 4;\n}\n",
    };
    const project = async (t) => {
        const root = makeTrackedTempDir(t);
        writeFiles(root, files);
        initGitCommit(root);
        await buildGraph(root, { graphOnly: true });
        return root;
    };

    it("patch without new source changes nothing", async (t) => {
        const root = await project(t),
            errors = [];
        let code = 0;
        await runCli(["node", "plexer", "patch", "src/math.js:other"], {
            cwd: root,
            stdinText: "",
            writeOut() {},
            writeErr: (text) => errors.push(text),
            exit: (c) => {
                code = c;
            },
        });
        assert.equal(code, 1);
        assert.match(errors.join(""), /new source.*--body.*--delete/);
        assert.equal(readFileSync(join(root, "src/math.js"), "utf8"), files["src/math.js"]);
    });

    it("counts only the lines that change, also when they are far apart", async (t) => {
        const root = await project(t);
        const result = await runStructuralRefactor(root, "change-signature", ["src/math.js:add"], {
            addParam: "b = 1",
            passArg: "1",
            dryRun: true,
        });
        assert.match(formatRefactorResult(result), /src\/use\.js \(\+2L \/ -2L/);
    });

    it("rename file:name takes the function of the file, not a method with that name", async (t) => {
        const root = await project(t);
        const result = await applyPlexerRename(root, "src/money.js:total", "sum", { dryRun: false });
        assert.equal(result.ok, true, result.error);
        const text = readFileSync(join(root, "src/money.js"), "utf8");
        assert.match(text, /export function sum\(/);
        assert.match(text, /    total\(\) \{/);
    });

    it("plexer test runs a test file that lies in a folder called helper", async (t) => {
        const root = await project(t);
        const result = await runImpactTests(root, { targets: ["src/helper/tax.js"], dryRun: true });
        assert.deepEqual(result.coupledTests, ["src/helper/tax.test.js"]);
    });
});
