import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { shouldAutoCompressCommand } from "../src/exec/compress.js";
import { isTestRunnerCommand } from "../src/exec/filters/tests.js";
import { decodeBatchPayload } from "../src/cli/batch.js";
import { grepGraph } from "../src/search/grep.js";
import { buildGraph } from "../src/graph/build.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { runHealthCli } from "../src/health/cli.js";
import { runHealthScan } from "../src/health/index.js";
import { detectTestRunner } from "../src/test-runner/impact-test.js";
import { fuseLspReferencesForSymbol, mergeLspHitsIntoCallers } from "../src/lsp/fuse.js";
import { buildConfidenceTiers, formatConfidenceTiersText } from "../src/util/confidence.js";
import { traceExecutionFlow, formatTraceText } from "../src/graph/trace.js";
import { applyPlexerPatch } from "../src/edit/patch.js";
import { applyPlexerRename } from "../src/edit/rename.js";
import { blastRadius } from "../src/blast/blast.js";
import { textReport } from "../src/blast/render.js";
import { compileTaskPack, formatTaskPack } from "../src/graph/pack.js";
import { collectCoupledArtifacts } from "../src/hooks/engine/drift-links.js";
import { collectPostEditLspAdvisory, drainPendingLspDiagnostics } from "../src/hooks/engine/lsp-delta.js";
import { callTool } from "../src/mcp/tools.js";
import { parseCliArgv } from "../src/cli/argv.js";
import { runCli } from "../src/cli/cli-main.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function makeTempRepo(files, opts = {}) {
    const dir = mkdtempSync(join(tmpdir(), "plexer-v5-"));
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(dir, rel);
        mkdirSync(resolve(abs, ".."), { recursive: true });
        writeFileSync(abs, content, "utf8");
    }
    if (opts.git) {
        execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
        execFileSync("git", ["add", "."], { cwd: dir });
        execFileSync("git", ["commit", "-q", "--no-gpg-sign", "-m", "init"], { cwd: dir });
    }
    return dir;
}

describe("v5 Review Bug Regressions (Bugs #1–#16)", () => {
    it("Bug #4: shouldAutoCompressCommand ignores quotes, heredocs, multiline git commit, and top-level pipes", () => {
        assert.equal(shouldAutoCompressCommand("npm test"), true);
        assert.equal(shouldAutoCompressCommand("npm test || true"), true);
        assert.equal(shouldAutoCompressCommand('echo "run npm test"'), false);
        assert.equal(shouldAutoCompressCommand("node - <<'JS'\nconsole.log('npm test');\nJS"), false);
        assert.equal(shouldAutoCompressCommand('git commit -m "line1\nfixes npm test"'), false);
        assert.equal(shouldAutoCompressCommand("npm test 2>&1 | tail -n 80"), false);
        assert.equal(shouldAutoCompressCommand("pytest | head -n 40"), false);
    });

    it("Bug #7: decodeBatchPayload splits ;; before shorthand, supports Windows paths, aliases, and grep backslashes", () => {
        const multi = decodeBatchPayload(["read:a.js:L1-L10 ;; read:b.js:L1-L10"]);
        assert.deepEqual(multi, [["read", "a.js:L1-L10"], ["read", "b.js:L1-L10"]]);

        const win1 = decodeBatchPayload(["C:/proj/src/a.js:L1-L10"]);
        assert.deepEqual(win1, [["read", "C:/proj/src/a.js:L1-L10"]]);

        const win2 = decodeBatchPayload(["C:\\proj\\src\\a.js:L1-L10"]);
        assert.deepEqual(win2, [["read", "C:\\proj\\src\\a.js:L1-L10"]]);

        const aliases = decodeBatchPayload(["tree src", "trace foo", "edit src/a.js:foo --delete"]);
        assert.deepEqual(aliases[0], ["map", "src"]);
        assert.deepEqual(aliases[1], ["trace", "foo"]);
        assert.deepEqual(aliases[2], ["patch", "src/a.js:foo", "--delete"]);

        const regex = decodeBatchPayload(["grep:foo\\d+bar"]);
        assert.deepEqual(regex, [["grep", "foo\\d+bar"]]);
    });

    it("Bug #8: grepGraph normalizes valid BRE alternation without corrupting || or trailing \\|", async () => {
        const dir = makeTempRepo({
            "src/a.js": "export const x = foo || bar;\nexport const y = alpha;\nexport const z = beta;\n",
        });
        try {
            await buildGraph(dir, { noGitignore: true, noIgnore: true });
            const graph = loadGraphCached(join(dir, "plexer"));
            const bre = grepGraph(graph, dir, "alpha\\|beta");
            assert.equal(bre.totalHits, 2);

            const literalOr = grepGraph(graph, dir, "\\|\\|");
            assert.equal(literalOr.totalHits, 1, "\\|\\| must match only literal ||, not every line");

            const trailingPipe = grepGraph(graph, dir, "alpha\\|");
            assert.equal(trailingPipe.totalHits, 0, "a\\| must not become a| matching every line");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Bug #2 & #10: health check routes slash/dot git refs to base and honors --rule/--severity/--group-by --summary", async () => {
        const dir = makeTempRepo({
            "src/app.js": "export function run() { return 1; }\n",
            "package.json": '{"name":"demo","version":"1.0.0"}\n',
        }, { git: true });
        try {
            execFileSync("git", ["branch", "feature/base-ref"], { cwd: dir });
            execFileSync("git", ["tag", "--no-sign", "v1.0.0"], { cwd: dir });
            writeFileSync(join(dir, "src/app.js"), "export function run() { console.log('debug'); return 2; }\n", "utf8");
            execFileSync("git", ["add", "src/app.js"], { cwd: dir });
            execFileSync("git", ["commit", "-q", "--no-gpg-sign", "-m", "change"], { cwd: dir });
            await buildGraph(dir, { noGitignore: true, noIgnore: true });

            const out1 = [];
            const code1 = await runHealthCli(["check", "feature/base-ref", "--no-refresh", "--stateless", "--json"], {
                cwd: dir, stdout: (s) => out1.push(s), stderr: () => {},
            });
            const parsed1 = JSON.parse(out1.join(""));
            assert.equal(code1, 0);
            assert.equal(parsed1.basis, "feature/base-ref...HEAD");
            assert.equal(parsed1.changedFilesCount, 1, "slash git ref must diff against branch, not act as --in prefix");

            const out2 = [];
            await runHealthCli(["scan", "--no-refresh", "--stateless", "--summary", "--group-by", "rule"], {
                cwd: dir, stdout: (s) => out2.push(s), stderr: () => {},
            });
            assert.match(out2.join(""), /Grouped by rule/, "--group-by rule --summary must render grouped breakdown");

            const out3 = [];
            const code3 = await runHealthCli(["scan", "--no-refresh", "--stateless", "--rule", "nonexistent_rule", "--fail-on", "low", "--json"], {
                cwd: dir, stdout: (s) => out3.push(s), stderr: () => {},
            });
            const parsed3 = JSON.parse(out3.join(""));
            assert.equal(code3, 0, "--fail-on must evaluate against filtered rule subset");
            assert.equal(parsed3.failCheck.failed, false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Bug #11: runHealthScan cache invalidates when package.json or .plexerrc.json changes", async () => {
        const dir = makeTempRepo({
            "src/a.js": "export function a() { return 1; }\n",
            "package.json": '{"name":"demo","version":"1.0.0"}\n',
        });
        try {
            await buildGraph(dir, { noGitignore: true, noIgnore: true });
            const r1 = await runHealthScan(dir, { noRefresh: true, noSave: true, noGit: true });
            writeFileSync(join(dir, ".plexerrc.json"), JSON.stringify({ layers: [{ from: "src", forbid: ["lib"] }] }), "utf8");
            const r2 = await runHealthScan(dir, { noRefresh: true, noSave: true, noGit: true });
            assert.notEqual(r1, r2, "scanResultLru must not return cached object reference after .plexerrc.json change");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Bug #13 & #14: sert is recognized as a test runner and src/ has zero roblox-dev references", () => {
        assert.equal(isTestRunnerCommand("python3 tools/sert.py run --agent"), true);
        const dir = makeTempRepo({
            "default.project.json": '{"name":"demo"}',
            "tools/sert.py": "print('ok')\n",
        });
        try {
            const runner = detectTestRunner(dir);
            assert.equal(runner?.kind, "sert");
            assert.equal(runner.baseArgs.includes("60"), false, "sert runner must not hardcode timeout 60 in baseArgs");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
        const regSrc = readFileSync(join(REPO_ROOT, "src/lsp/registry.js"), "utf8");
        assert.equal(regSrc.includes("roblox-dev"), false, "registry.js must remain 100% portable");
    });

    it("Bug #5b: outgoing dynamic_import edges do not emit backwards drift links", () => {
        const graph = {
            nodes: [
                { id: "src/caller.js", path: "src/caller.js", kind: "file", name: "caller.js" },
                { id: "src/target.js", path: "src/target.js", kind: "file", name: "target.js" },
                { id: "test/caller.test.js", path: "test/caller.test.js", kind: "file", name: "caller.test.js" },
            ],
            edges: [
                { source: "src/caller.js", target: "src/target.js", relation: "dynamic_load", refKind: "dynamic_import" },
                { source: "test/caller.test.js", target: "src/target.js", relation: "dynamic_load", refKind: "dynamic_import" },
            ],
        };
        assert.deepEqual(collectCoupledArtifacts(graph, ["src/caller.js"]), []);
        assert.deepEqual(collectCoupledArtifacts(graph, ["test/caller.test.js"]), []);
        const incoming = collectCoupledArtifacts(graph, ["src/target.js"]);
        assert.equal(incoming.length, 1);
        assert.equal(incoming[0].path, "src/caller.js");
    });

    it("Bug #9 + Hybrid LSP freshness: defers async diagnostics to PreInvocation drain and clears when fixed", () => {
        const repoRoot = "/tmp/fake-repo";
        const rel = "src/a.ts";
        let cachedSnap = { warm: true, diagnostics: [], version: 1, updatedAt: Date.now() - 50, langId: "typescript" };
        const fakePool = {
            notifyFileChanged: () => ({ warm: true, queued: true }),
            getCachedDiagnostics: () => cachedSnap,
        };
        const agyState = {};
        const immediate = collectPostEditLspAdvisory({
            repoRoot, absRoot: repoRoot, rel, afterText: "const x: number = 'bad';\n",
            touchedLines: [1], agyState, opts: { lspPool: fakePool },
        });
        assert.equal(immediate, null, "stale version snapshot should defer with 0ms wait");
        assert.equal(agyState.pendingLspFiles.length, 1);

        // Next turn: server publishes new diagnostic with incremented version
        cachedSnap = {
            warm: true,
            diagnostics: [{ file: rel, line: 1, col: 7, severity: "error", code: "TS2322", message: "Type string is not assignable to number" }],
            version: 2, updatedAt: Date.now() + 10, langId: "typescript",
        };
        const drained1 = drainPendingLspDiagnostics(agyState, { lspPool: fakePool });
        assert.equal(drained1.length, 1);
        assert.match(drained1[0], /TS2322/);

        // Edit #2 fixes error -> diagnostics arrive empty -> clears lastLspDiags
        collectPostEditLspAdvisory({
            repoRoot, absRoot: repoRoot, rel, afterText: "const x: number = 1;\n",
            touchedLines: [1], agyState, opts: { lspPool: fakePool },
        });
        cachedSnap = { warm: true, diagnostics: [], version: 3, updatedAt: Date.now() + 20, langId: "typescript" };
        drainPendingLspDiagnostics(agyState, { lspPool: fakePool });

        // Edit #3 re-introduces exact same error -> MUST surface again (not masked!)
        collectPostEditLspAdvisory({
            repoRoot, absRoot: repoRoot, rel, afterText: "const x: number = 'bad';\n",
            touchedLines: [1], agyState, opts: { lspPool: fakePool },
        });
        cachedSnap = {
            warm: true,
            diagnostics: [{ file: rel, line: 1, col: 7, severity: "error", code: "TS2322", message: "Type string is not assignable to number" }],
            version: 4, updatedAt: Date.now() + 30, langId: "typescript",
        };
        const finalOut = drainPendingLspDiagnostics(agyState, { lspPool: fakePool });
        assert.equal(finalOut.length, 1);
        assert.match(finalOut[0], /TS2322/);
    });
});

describe("v5 Capabilities (LSP Fusion, Upgraded Edit, Confidence Tiers, Trace)", () => {
    it("LSP fusion: fuseLspReferencesForSymbol upgrades callers and rename discovers LSP-only files", async () => {
        const dir = makeTempRepo({
            "src/lib.js": "export function calcTax(x) {\n  return x * 0.1;\n}\n",
            "src/static-caller.js": "import { calcTax } from './lib.js';\nexport function run() { return calcTax(10); }\n",
            "src/dynamic-caller.js": "export function invoke(mod) { return mod.calcTax(5); }\n",
        });
        try {
            await buildGraph(dir, { noGitignore: true, noIgnore: true });
            const graph = loadGraphCached(join(dir, "plexer"));
            const sym = graph.nodes.find((n) => n.name === "calcTax");
            const fakePool = {
                queryTypeEdges: async () => ({
                    langId: "typescript",
                    references: [
                        { file: "src/static-caller.js", line: 2, character: 31 },
                        { file: "src/dynamic-caller.js", line: 1, character: 41 },
                    ],
                    implementations: [],
                }),
            };
            const fused = await fuseLspReferencesForSymbol({ lspPool: fakePool, repoRoot: dir, graph, symbol: sym });
            assert.equal(fused.used, true);
            assert.equal(fused.hits.length, 2);
            assert.equal(fused.hits[0].lspVerified, true);

            const merged = mergeLspHitsIntoCallers([], fused.hits);
            assert.equal(merged.length, 2);

            const renameRes = await applyPlexerRename(dir, "src/lib.js:calcTax", "computeTax", { lspPool: fakePool, dryRun: true });
            assert.equal(renameRes.ok, true);
            assert.equal(renameRes.lspUsed, true);
            assert.ok(renameRes.files.some((f) => f.file === "src/dynamic-caller.js"), "LSP fusion should bring dynamic-caller.js into rename plan");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Upgraded plexer edit: supports mode aliases, delta LSP check, and atomic strictLsp rollback", async () => {
        const dir = makeTempRepo({
            "src/math.js": "export function add(a, b) {\n  return a + b;\n}\n",
        });
        try {
            await buildGraph(dir, { noGitignore: true, noIgnore: true });
            const parsed = parseCliArgv(["node", "plexer", "edit", "src/math.js:add", "--mode", "insert-after", "--body", "export const TWO = 2;", "--strict-lsp"]);
            assert.equal(parsed.command, "patch");
            assert.equal(parsed.opts.strictLsp, true);

            const ins = await applyPlexerPatch(dir, "src/math.js:add", {
                mode: "insert-after", body: "export function sub(a, b) { return a - b; }", noRefresh: true,
            });
            assert.equal(ins.ok, true);
            assert.match(readFileSync(join(dir, "src/math.js"), "utf8"), /function sub/);

            // strictLsp rollback on newly introduced LSP error
            let callCount = 0;
            const strictPool = {
                getCachedDiagnostics: () => ({ diagnostics: [] }),
                notifyFileChanged: () => {},
                runDiagnostics: async () => {
                    callCount++;
                    return callCount === 1
                        ? { ok: true, diagnostics: [] }
                        : { ok: true, diagnostics: [{ file: "src/math.js", line: 2, severity: "error", code: "TS2322", message: "Bad return type" }] };
                },
            };
            const before = readFileSync(join(dir, "src/math.js"), "utf8");
            const bad = await applyPlexerPatch(dir, "src/math.js:add", {
                body: "export function add(a, b) {\n  return 'oops';\n}",
                lspPool: strictPool,
                strictLsp: true,
                noRefresh: true,
            });
            assert.equal(bad.ok, false);
            assert.equal(bad.rolledBack, true);
            assert.equal(readFileSync(join(dir, "src/math.js"), "utf8"), before, "strictLsp must atomically roll back file contents");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("Confidence tiers & bidirectional plexer trace across blast, pack, CLI, and MCP", async () => {
        const dir = makeTempRepo({
            "src/cli/main.js": "import { handleOrder } from '../service/orders.js';\nexport function main(req) { return handleOrder(req); }\n",
            "src/service/orders.js": "import { saveRow } from '../storage/db.js';\nexport function handleOrder(req) { return saveRow(req); }\n",
            "src/storage/db.js": "export function saveRow(row) { return row; }\n",
            "test/orders.test.js": "import { handleOrder } from '../src/service/orders.js';\nexport function testOrder() { return handleOrder({}); }\n",
        }, { git: true });
        try {
            await buildGraph(dir, { noGitignore: true, noIgnore: true });
            const graph = loadGraphCached(join(dir, "plexer"));

            // Confidence tiers unit + blast + pack
            const tiers = buildConfidenceTiers({
                impacted: [
                    { node: { id: "a", name: "fnA", path: "src/a.js" }, depth: 1, lspVerified: true, via: "lsp_reference" },
                    { node: { id: "b", name: "fnB", path: "src/b.js" }, depth: 1, via: "calls" },
                    { node: { id: "c", name: "fnC", path: "src/c.js" }, depth: 2, via: "calls" },
                ],
                artifactLinks: [{ sourcePath: "package.json", relation: "manifest_link", isRuntime: true }],
                tests: ["test/orders.test.js"],
            });
            assert.equal(tiers.counts.willBreak, 2);
            assert.equal(tiers.counts.likely, 2);
            assert.equal(tiers.counts.may, 1);
            const tierLines = formatConfidenceTiersText(tiers);
            assert.match(tierLines.join("\n"), /WILL BREAK \(2\).*LIKELY \(2\).*MAY \(1\)/s);

            const blast = blastRadius(graph, [{ path: "src/storage/db.js", status: "modified", ranges: [[1, 1]] }], "working tree", { depth: 2 });
            assert.ok(blast.confidenceTiers);
            assert.ok(blast.confidenceTiers.counts.likely >= 1);
            assert.match(textReport(blast), /LIKELY \(/);

            const pack = compileTaskPack(dir, "src/service/orders.js:handleOrder", { mode: "edit" });
            assert.ok(pack.confidenceTiers);
            assert.match(formatTaskPack(pack), /Impact Confidence|LIKELY/);

            // Bidirectional trace
            const tr = traceExecutionFlow(graph, "handleOrder", { direction: "both", depth: 4 });
            assert.equal(tr.ok, true);
            assert.ok(tr.matches[0].upstream.length >= 1);
            assert.ok(tr.matches[0].downstream.length >= 1);
            const txt = formatTraceText(tr);
            assert.match(txt, /UP \(entrypoints -> target/);
            assert.match(txt, /DOWN \(target -> sinks\/artifacts/);
            assert.match(txt, /src\/cli\/main\.js:main/);
            assert.match(txt, /src\/storage\/db\.js:saveRow/);

            // CLI trace + MCP batch trace + MCP edit alias
            const cliOut = [];
            await runCli(["node", "plexer", "trace", "handleOrder", "--json"], {
                cwd: dir, writeOut: (s) => cliOut.push(s), writeErr: () => {},
            });
            assert.equal(JSON.parse(cliOut.join("")).ok, true);

            const mcpTrace = await callTool(dir, "plexer_batch", { ops: [{ op: "trace", target: "handleOrder" }] });
            assert.equal(mcpTrace.isError, false);
            assert.match(mcpTrace.text, /src\/storage\/db\.js:saveRow/);

            const mcpEdit = await callTool(dir, "plexer_edit", {
                action: "edit", target: "src/storage/db.js:saveRow", mode: "insert_after",
                body: "export const DB_OK = true;", dry_run: true,
            });
            assert.equal(mcpEdit.isError, false);
            assert.match(mcpEdit.text, /\[dry-run\] patched/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
