import "../helpers/surface-helpers.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import * as plexerIndex from "../../src/index.js";
import { buildGraph } from "../../src/graph/build.js";
import { callTool, capMcpText, CODE_MODE_TOOLS, TOOLS } from "../../src/mcp/tools.js";
import { HEALTH_MCP_ACTIONS, HEALTH_MCP_FORMATS } from "../../src/mcp/health-tool.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

function makeGitRepo(prefix, files) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: dir });
    for (const [rel, content] of Object.entries(files)) {
        const full = join(dir, rel);
        mkdirSync(resolve(full, ".."), { recursive: true });
        writeFileSync(full, content, "utf8");
    }
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir });
    return dir;
}

describe("MCP tools, TypeScript declarations, packaging and CI", () => {
    it("plexer_batch honors readOnlyHint:true by rejecting mutating health ops (fix --apply, review --import, save:true)", async () => {
        const repo = makeGitRepo("plexer-batch-ro-", {
            "src/a.js": "export function run() {\n    console.log('debug');\n    return 1;\n}\n",
        });
        try {
            await buildGraph(repo);
            const batchTool = CODE_MODE_TOOLS.find((t) => t.name === "plexer_batch");
            assert.equal(batchTool?.annotations?.readOnlyHint, true);

            const fixApply = await callTool(repo, "plexer_batch", {
                ops: [{ op: "health", action: "fix", apply: true }],
            });
            assert.equal(fixApply.isError, true, "plexer_batch must reject health fix with apply:true");
            assert.match(fixApply.text, /read-only/i);
            assert.ok(
                readFileSync(join(repo, "src/a.js"), "utf8").includes("console.log"),
                "source file must remain unmodified",
            );

            const nestedFixApply = await callTool(repo, "plexer_batch", {
                ops: [{ op: "health", action: "fix", options: { apply: true } }],
            });
            assert.equal(nestedFixApply.isError, true, "plexer_batch must reject nested options.apply:true");

            const reviewImport = await callTool(repo, "plexer_batch", {
                ops: [{ op: "health", action: "review", importFile: "review.json" }],
            });
            assert.equal(reviewImport.isError, true, "plexer_batch must reject health review with importFile");
            assert.match(reviewImport.text, /read-only/i);

            const scanSave = await callTool(repo, "plexer_batch", {
                ops: [{ op: "health", action: "scan", save: true }],
            });
            assert.equal(scanSave.isError, true, "plexer_batch must reject health scan with save:true");

            // Read-only health ops inside plexer_batch still succeed
            const roScan = await callTool(repo, "plexer_batch", {
                ops: [{ op: "health", action: "scan", format: "json" }],
            });
            assert.equal(roScan.isError, false, `read-only health scan in plexer_batch failed: ${roScan.text}`);
            assert.equal(
                JSON.parse(roScan.text).runId,
                null,
                "read-only batch scan must force stateless:true (no SQLite write)",
            );
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("plexer_health MCP schema enumerates Wave 4 actions & formats and excludes removed Wave 3 actions", () => {
        const healthTool = TOOLS.find((t) => t.name === "plexer_health");
        assert.ok(healthTool);
        assert.deepEqual(healthTool.inputSchema.properties.action.enum, [
            "scan",
            "check",
            "tree",
            "fix",
            "review",
            "trend",
            "next",
        ]);
        assert.deepEqual(healthTool.inputSchema.properties.action.enum, HEALTH_MCP_ACTIONS);
        assert.deepEqual(healthTool.inputSchema.properties.format.enum, ["text", "json", "sarif"]);
        assert.deepEqual(healthTool.inputSchema.properties.format.enum, HEALTH_MCP_FORMATS);

        const removedWave3 = [
            "status",
            "backlog",
            "show",
            "detect",
            "prompt",
            "resolve",
            "suppress",
            "skip",
            "wontfix",
            "reopen",
            "autofix",
            "move",
            "plan",
        ];
        for (const verb of removedWave3) {
            assert.equal(
                healthTool.inputSchema.properties.action.enum.includes(verb),
                false,
                `must exclude removed verb ${verb}`,
            );
        }
        for (const prop of [
            "only",
            "path",
            "subdir",
            "base",
            "apply",
            "dry_run",
            "rule",
            "lens",
            "importFile",
            "save",
            "fail_on",
        ]) {
            assert.ok(prop in healthTool.inputSchema.properties, `missing Wave 4 property ${prop}`);
        }
    });

    it("plexer_health tree with MCP repo-selector args.dir returns non-empty repo treemap (no collision)", async () => {
        const repo = makeGitRepo("plexer-tree-dir-", {
            "src/app.js": "export function greet(name) { return `hi ${name}`; }\n",
            "src/lib/math.js": "export function add(a, b) { return a + b; }\n",
        });
        try {
            await buildGraph(repo);
            // Call from an unrelated cwd while targeting `repo` via MCP `args.dir`
            const res = await callTool(tmpdir(), "plexer_health", {
                action: "tree",
                format: "json",
                dir: repo,
                stateless: true,
            });
            assert.equal(res.isError, false, `plexer_health tree failed: ${res.text}`);
            const data = JSON.parse(res.text);
            assert.equal(data.mode, "tree");
            assert.ok(
                (data.tree?.file_count ?? 0) >= 2,
                `expected >= 2 files in treemap, got ${data.tree?.file_count}`,
            );
            assert.equal(data.meta?.file_count, data.tree?.file_count);

            // Subdirectory filter works via `subdir` without colliding with `dir`
            const subRes = await callTool(tmpdir(), "plexer_health", {
                action: "tree",
                format: "json",
                dir: repo,
                subdir: "src/lib",
                stateless: true,
            });
            assert.equal(subRes.isError, false);
            const subData = JSON.parse(subRes.text);
            assert.equal(subData.tree?.file_count, 1);
        } finally {
            rmSync(repo, { recursive: true, force: true });
        }
    });

    it("workspaceHealth caps output, collects all children on failOn breach, and merges valid SARIF 2.1.0", async () => {
        const wsRoot = mkdtempSync(join(tmpdir(), "plexer-ws-health-"));
        try {
            const childA = join(wsRoot, "svc-a");
            const childB = join(wsRoot, "svc-b");
            for (const [childDir, code] of [
                [childA, "export function a() { try { return 1; } catch (e) {} }\n"],
                [childB, "export function b() { return 2; }\n"],
            ]) {
                mkdirSync(join(childDir, "src"), { recursive: true });
                execFileSync("git", ["init", "-q", "-b", "main"], { cwd: childDir });
                execFileSync("git", ["config", "user.name", "Test"], { cwd: childDir });
                execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: childDir });
                writeFileSync(join(childDir, "src", "index.js"), code, "utf8");
                execFileSync("git", ["add", "."], { cwd: childDir });
                execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: childDir });
                await buildGraph(childDir);
            }
            mkdirSync(join(wsRoot, "plexer"), { recursive: true });
            writeFileSync(
                join(wsRoot, "plexer", "workspace.json"),
                JSON.stringify({ version: 1, children: ["svc-a", "svc-b"] }, null, 2),
                "utf8",
            );

            // failOn triggers on svc-a, yet svc-b must STILL be included with isError: true
            const jsonRes = await callTool(wsRoot, "plexer_health", {
                action: "scan",
                format: "json",
                fail_on: "medium",
                stateless: true,
            });
            assert.equal(jsonRes.isError, true, "workspace health must propagate failOn breach as isError:true");
            const parsedJson = JSON.parse(jsonRes.text);
            assert.equal(parsedJson.workspace, true);
            assert.ok("svc-a" in parsedJson.repos, "svc-a must be present");
            assert.ok("svc-b" in parsedJson.repos, "svc-b must not be dropped after svc-a failOn breach");

            // format: "sarif" must produce a single valid SARIF 2.1.0 document with runs for both children
            const sarifRes = await callTool(wsRoot, "plexer_health", {
                action: "scan",
                format: "sarif",
                stateless: true,
            });
            assert.equal(sarifRes.isError, false, `workspace SARIF failed: ${sarifRes.text}`);
            const sarif = JSON.parse(sarifRes.text);
            assert.equal(sarif.version, "2.1.0");
            assert.equal(sarif.runs.length, 2);
            assert.deepEqual(sarif.runs.map((r) => r.properties?.repo).sort(), ["svc-a", "svc-b"]);
        } finally {
            rmSync(wsRoot, { recursive: true, force: true });
        }
    });

    it("capMcpText keeps truncation footers", () => {
        const huge = Array.from({ length: 600 }, (_, i) => `line ${i}: ${"x".repeat(40)}`).join("\n");
        const cappedDefault = capMcpText(huge);
        assert.ok(Buffer.byteLength(cappedDefault, "utf8") <= 8800);
        assert.match(cappedDefault, /truncated to MCP 8\.8 KB cap/);

        const cappedBatch = capMcpText(huge, 14000);
        assert.ok(Buffer.byteLength(cappedBatch, "utf8") <= 14000);
        assert.match(cappedBatch, /truncated to MCP 14 KB cap/);
    });

    it(".github/workflows/release.yml gates jobs.publish on inputs.dry_run != true and enables provenance", () => {
        const yml = readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
        assert.match(
            yml,
            /if:\s*github\.event_name == 'push' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.dry_run != true\)/,
            "jobs.publish must gate workflow_dispatch on inputs.dry_run != true",
        );
        assert.match(yml, /provenance:\s*"true"/, "release.yml should enable npm provenance");
    });

    it("src/index.d.ts declares every exported symbol from src/index.js and zero nonexistent exports", () => {
        const dts = readFileSync(join(REPO_ROOT, "src", "index.d.ts"), "utf8");
        const jsExports = Object.keys(plexerIndex).sort();
        const dtsExports = new Set();
        for (const m of dts.matchAll(
            /^export\s+(?:declare\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z0-9_$]+)/gm,
        )) {
            dtsExports.add(m[1]);
        }
        assert.deepEqual([...dtsExports].sort(), jsExports);

        for (const removed of ["formatHealthMarkdown", "healthAsync"]) {
            assert.equal(dtsExports.has(removed), false, `src/index.d.ts must not export nonexistent ${removed}`);
        }
        assert.match(dts, /export type VizTab =[^;]*"code"[^;]*"files"[^;]*"outline"/);
        assert.match(dts, /export function startMcpServer\([\s\S]*?opts\?:\s*\{[^}]*codeMode\?:\s*boolean/);
    });

    it("package.json does not declare unused commander dependency", () => {
        const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
        assert.equal(
            "commander" in (pkg.dependencies ?? {}),
            false,
            "unused commander must be removed from dependencies",
        );
        assert.ok("tree-sitter-wasm" in (pkg.dependencies ?? {}));
        assert.ok("web-tree-sitter" in (pkg.dependencies ?? {}));
    });
});
