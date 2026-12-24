import '../helpers/surface-helpers.js';
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
    Plexer,
    buildGraph,
    checkGraph,
    ask,
    skeleton,
    grepGraph,
    resolveSymbol,
    edgeWalk,
    buildRepoMap,
    exportViz,
} from "../../src/index.js";
import { extractFile, warmDepthGrammars } from "../../src/graph/extract.js";
import { warmGenericGrammars, extractGeneric } from "../../src/graph/generic.js";
import { normalizeLuauForParse } from "../../src/graph/luau/normalize.js";
import { loadGraphCached } from "../../src/context/graph-store.js";
import { callTool } from "../../src/mcp/tools.js";
import { claudeDistDir, claudeScriptPath, packageRootDir } from "../../src/util/claude-paths.js";
import { contextDirFor, envTruthy, readGraph, wiringPath } from "../../src/context/node-file.js";
import { scopeLabel, scopeOf, scopesHereClause } from "../../src/context/scopes.js";
import { WALK_RELATIONS, computeInDegree } from "../../src/context/symbol-query.js";
import { hasPlexerIndex, isAutoBuildableRepo, nearestPlexerRoot } from "../../src/graph/root.js";
import { writeGraph } from "../../src/storage/wiring-io.js";
import { BIN_LAUNCH, isPlexerEntry, mergeJsonKey, readJsonObject, writeOwned } from "../../src/util/config-write.js";
import { contentHash } from "../../src/util/id.js";
import { normalizePathPrefix, pathUnderPrefix, pushMap, relPosix, stripTrailingSlashes, toPosixPath } from "../../src/util/paths.js";
import { needlesForName, parseSpan, plural, spanRange, spanStart } from "../../src/util/spans.js";

describe("WASM Tree-Sitter Extraction (Depth + Breadth + Luau)", () => {
    it("extracts TypeScript, Python, Go, Rust, C, and Luau symbols via WASM without native addons", async () => {
        await warmDepthGrammars();
        await warmGenericGrammars(["rust", "c", "luau"]);

        const ts = extractFile("src/app.ts", "export function greet(name: string): string { return helper(name); }\n");
        assert.ok(ts);
        assert.ok(ts.nodes.some((n) => n.name === "greet" && n.kind === "function"));
        assert.ok(ts.rawEdges.some((e) => e.name === "helper" && e.relation === "calls"));

        const py = extractFile("pkg/mod.py", "def compute(x: int) -> int:\n    return transform(x)\n");
        assert.ok(py);
        assert.ok(py.nodes.some((n) => n.name === "compute"));
        assert.ok(py.rawEdges.some((e) => e.name === "transform"));

        const go = extractFile("main.go", "package main\nfunc Run() { helper() }\n");
        assert.ok(go);
        assert.ok(go.nodes.some((n) => n.name === "Run"));

        const rs = extractGeneric("src/lib.rs", "pub fn verify(input: &str) -> bool { check_inner(input) }\n");
        assert.ok(rs);
        assert.ok(rs.nodes.some((n) => n.name === "verify"));

        const c = extractGeneric("src/util.c", "int add(int a, int b) { return a + b; }\n");
        assert.ok(c);
        assert.ok(c.nodes.some((n) => n.name === "add"));

        const luau = extractGeneric(
            "src/Module.luau",
            "local Module = {}\nfunction Module.run(x: number): number\n\treturn x + 1\nend\nreturn Module\n",
        );
        assert.ok(luau);
        assert.ok(luau.nodes.some((n) => n.name === "Module.run" || n.name === "run"));
    });

    it("normalizes 2024-2026 Luau syntax while preserving exact line count", async () => {
        await warmGenericGrammars(["luau"]);
        const src = [
            "--!strict",
            "const MAX_ITEMS = 100",
            "export type Option<T> =",
            "\t| { kind: 'some', value: T }",
            "\t| { kind: 'none' }",
            "@[native, checked]",
            "local function compute<T...>(items: { [number]: string, count: number }, ...: T...): number",
            "\tlocal x = (1 + 2) :: number",
            "\treturn x + MAX_ITEMS",
            "end",
            "return { compute = compute }",
        ].join("\n");

        const norm = normalizeLuauForParse(src);
        assert.equal(norm.split("\n").length, src.split("\n").length, "line count must be preserved");
        const ex = extractGeneric("src/Modern.luau", src);
        assert.ok(ex);
        assert.ok(ex.nodes.some((n) => n.name.includes("compute")));
    });
});

describe("Luau / Roblox Graph Indexing, Querying, Viz & MCP", () => {
    it("indexes a Rojo + .luaurc Luau repository (barrels, DI loaders, :GetChildren() factories) and answers ask, grep, callers, skeleton, map, viz, and MCP", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-luau-test-"));
        try {
            execFileSync("git", ["init", "-q"], { cwd: tmp });
            writeFileSync(
                join(tmp, "default.project.json"),
                JSON.stringify({
                    name: "TestProject",
                    tree: {
                        $path: "src",
                    },
                }),
            );
            writeFileSync(
                join(tmp, ".luaurc"),
                JSON.stringify({
                    aliases: {
                        shared: "src/Shared",
                    },
                }),
            );

            mkdirSync(join(tmp, "src", "Shared", "Util"), { recursive: true });
            mkdirSync(join(tmp, "src", "Commands"), { recursive: true });
            mkdirSync(join(tmp, "src", "Widgets", "Components"), { recursive: true });

            writeFileSync(
                join(tmp, "src", "init.luau"),
                [
                    "local Shared = script:WaitForChild('Shared')",
                    "local App = {",
                    "\tscript = script,",
                    "\tShared = Shared,",
                    "\tmodules = Shared,",
                    "\tUtil = require(Shared:WaitForChild('Util')),",
                    "\tValidate = require(Shared:WaitForChild('Validate')),",
                    "}",
                    "return App",
                ].join("\n"),
            );

            writeFileSync(
                join(tmp, "src", "Widgets", "Components", "Modal.luau"),
                [
                    "local Modal = {}",
                    "function Modal.new(props)",
                    "\treturn props",
                    "end",
                    "return Modal",
                ].join("\n"),
            );

            writeFileSync(
                join(tmp, "src", "Widgets", "init.luau"),
                [
                    "local Widgets = { registry = {} }",
                    "function Widgets.registerAll()",
                    "\tfor _, child in script.Components:GetChildren() do",
                    "\t\tWidgets.registry[child.Name] = require(child)",
                    "\tend",
                    "end",
                    "function Widgets.new(className: string)",
                    "\treturn Widgets.registry[className].new",
                    "end",
                    "return Widgets",
                ].join("\n"),
            );

            writeFileSync(
                join(tmp, "src", "Shared", "Validate.luau"),
                [
                    "local Validate = {}",
                    "export type ValidationResult = { ok: boolean, reason: string? }",
                    "function Validate.check(input: any): ValidationResult",
                    "\tif type(input) ~= 'string' then",
                    "\t\treturn { ok = false, reason = 'expected string' }",
                    "\tend",
                    "\treturn { ok = true }",
                    "end",
                    "return Validate",
                ].join("\n"),
            );

            writeFileSync(
                join(tmp, "src", "Shared", "Util", "Table.luau"),
                [
                    "local Table = {}",
                    "function Table.freezeDeep(t: { [any]: any })",
                    "\treturn table.freeze(t)",
                    "end",
                    "return Table",
                ].join("\n"),
            );

            writeFileSync(
                join(tmp, "src", "Shared", "Util", "init.luau"),
                [
                    "local Table = require(script.Table)",
                    "return {",
                    "\tTable = Table,",
                    "}",
                ].join("\n"),
            );

            writeFileSync(
                join(tmp, "src", "Commands", "Kick.luau"),
                [
                    "local Validate = require('@shared/Validate')",
                    "local Util = require(script.Parent.Parent.Shared.Util)",
                    "local Widgets = require(script.Parent.Parent.Widgets)",
                    "local targetSpec = {",
                    "\tnormalize = function(raw)",
                    "\t\treturn tostring(raw)",
                    "\tend,",
                    "}",
                    "return function(app)",
                    "\tlocal mods = app.modules",
                    "\tlocal ExtraValidate = require(mods.Validate)",
                    "\tfunction app.kickPlayer(ctx, target)",
                    "\t\tlocal cleaned = targetSpec.normalize(target)",
                    "\t\tlocal res = Validate.check(cleaned)",
                    "\t\tExtraValidate.check(target)",
                    "\t\tapp.Util.Table.freezeDeep(res)",
                    "\t\tctx.Validate.check(target)",
                    "\t\tWidgets.new 'Modal' { title = 'Kicked' }",
                    "\t\treturn res.ok",
                    "\tend",
                    "end",
                ].join("\n"),
            );

            const res = await buildGraph(tmp);
            assert.ok(res.nodes > 0);
            assert.ok(res.edges > 0);
            assert.ok(res.languages.includes("luau"));

            // Check freshness
            const chk = await checkGraph(tmp);
            assert.equal(chk.ok, true);

            // Ask
            const askRes = ask(tmp, "Validate check", { source: true });
            assert.ok(askRes.hits.length > 0);
            assert.ok(askRes.hits.some((h) => h.pointer.includes("Validate.luau")));
            assert.ok(askRes.hits[0].code);

            // Skeleton
            const skel = skeleton(tmp, "Validate.luau");
            assert.equal(skel.file, "src/Shared/Validate.luau");
            assert.ok(skel.entries.some((e) => e.name.includes("check")));

            // Load graph and grep
            const graph = loadGraphCached(join(tmp, "plexer"));
            assert.ok(graph);
            const grepRes = grepGraph(graph, tmp, "freezeDeep", { fixed: true });
            assert.ok(grepRes.groups.length > 0);

            // Callers (Validate.check, barrel-prefixed App.Validate.check, DI-routed Table.freezeDeep, and :GetChildren() factory Modal.new)
            const targets = resolveSymbol(graph, "App.Validate.check");
            assert.ok(targets.length > 0);
            const walk = edgeWalk(graph, targets[0], "in", 2);
            assert.ok(walk.some((s) => s.node.path.includes("Kick.luau")));

            const tableTargets = resolveSymbol(graph, "Table.freezeDeep");
            assert.ok(tableTargets.length > 0);
            const tableWalk = edgeWalk(graph, tableTargets[0], "in", 2);
            assert.ok(tableWalk.some((s) => s.node.id.includes("Kick.luau#kickPlayer")));

            const modalTargets = resolveSymbol(graph, "Modal.new");
            assert.ok(modalTargets.length > 0);
            const modalWalk = edgeWalk(graph, modalTargets[0], "in", 2);
            assert.ok(modalWalk.some((s) => s.node.id.includes("Kick.luau#kickPlayer")));

            const specTargets = resolveSymbol(graph, "targetSpec.normalize");
            assert.ok(specTargets.length > 0, "non-primary camelCase table field function must be qualified as targetSpec.normalize");
            const specWalk = edgeWalk(graph, specTargets[0], "in", 2);
            assert.ok(specWalk.some((s) => s.node.id.includes("Kick.luau#kickPlayer")));

            // Repo map
            const map = buildRepoMap(graph);
            assert.ok(map.dirs.length > 0);

            // Viz export
            const vizDir = join(tmp, "viz-out");
            const viewerDir = fileURLToPath(new URL("../../src/viewer/", import.meta.url));
            const exported = exportViz({
                contextDir: join(tmp, "plexer"),
                viewerDir,
                outDir: vizDir,
                repoName: "TestProject",
            });
            assert.ok(existsSync(exported.file));
            const html = readFileSync(exported.file, "utf8");
            assert.ok(html.includes("TestProject"));
            assert.ok(html.includes("graph-canvas"));
            assert.ok(!html.includes("symbol-limit-select"));
            assert.ok(html.includes("insp-source-box"));
            assert.ok(html.includes("insp-hops"));
            const ctxMatch = html.match(/contextGraph:\s*(\{.*?\}),\n\s*codeGraph:\s*(\{.*?\})\n\};<\/script>/);
            assert.ok(ctxMatch, "exported HTML must embed window.__PLEXER_DATA__ JSON");
            const contextGraph = JSON.parse(ctxMatch[1]);
            const codeGraph = JSON.parse(ctxMatch[2]);
            assert.equal(contextGraph.meta.repoName, "TestProject");
            assert.equal(contextGraph.meta.defaultTab, "code");
            assert.ok(
                (codeGraph?.format === "plexer-cg-v2" && codeGraph.nodes?.n > 0) ||
                (Array.isArray(codeGraph?.nodes) && codeGraph.nodes.length > 0),
                "exported codeGraph must embed non-empty compact or GraphV1 nodes",
            );
            assert.deepEqual(contextGraph.nodes, []);

            // Viz live server (/api/source excerpt + L-prefixed span + path-jail & secret-file guard)
            writeFileSync(join(tmp, ".env"), "AWS_SECRET_ACCESS_KEY=super_secret_value\n", "utf8");
            writeFileSync(join(tmp, ".env.local"), "API_TOKEN=local_secret_value\n", "utf8");
            writeFileSync(join(tmp, "secret.key"), "-----BEGIN PRIVATE KEY-----\n", "utf8");
            writeFileSync(join(tmp, "unindexed.txt"), "not in wiring.json\n", "utf8");
            const { startVizServer } = await import("../../src/viz/serve.js");
            const srv = await startVizServer({
                root: tmp,
                contextDir: join(tmp, "plexer"),
                viewerDir,
                port: 4580,
                repoName: "TestProject",
            });
            try {
                const srcRes = await fetch(`${srv.url}/api/source?path=src/Shared/Validate.luau&span=3-8`);
                assert.equal(srcRes.status, 200);
                assert.equal(srcRes.headers.get("cross-origin-resource-policy"), "same-origin");
                assert.equal(srcRes.headers.get("x-content-type-options"), "nosniff");
                assert.equal(srcRes.headers.get("x-frame-options"), "DENY");
                const srcJson = await srcRes.json();
                assert.equal(srcJson.startLine, 3);
                assert.ok(srcJson.lines.some((l) => l.text.includes("Validate.check")));

                const lSpanRes = await fetch(`${srv.url}/api/source?path=src/Shared/Validate.luau&span=L3-L8`);
                assert.equal(lSpanRes.status, 200);
                const lSpanJson = await lSpanRes.json();
                assert.equal(lSpanJson.startLine, 3);
                assert.equal(lSpanJson.endLine, 8);
                assert.equal(lSpanJson.spanEndLine, 8);

                const forbidden = await fetch(`${srv.url}/api/source?path=../../etc/passwd`);
                assert.equal(forbidden.status, 403);

                const dotEnvForbidden = await fetch(`${srv.url}/api/source?path=.env`);
                assert.equal(dotEnvForbidden.status, 403);

                const dotEnvLocalForbidden = await fetch(`${srv.url}/api/source?path=.env.local`);
                assert.equal(dotEnvLocalForbidden.status, 403);

                const secretKeyForbidden = await fetch(`${srv.url}/api/source?path=secret.key`);
                assert.equal(secretKeyForbidden.status, 403);

                const gitConfigForbidden = await fetch(`${srv.url}/api/source?path=.git/config`);
                assert.equal(gitConfigForbidden.status, 403);

                const unindexedAllowed = await fetch(`${srv.url}/api/source?path=unindexed.txt`);
                assert.equal(unindexedAllowed.status, 200);
                const unindexedJson = await unindexedAllowed.json();
                assert.ok(unindexedJson.lines.some((l) => l.text.includes("not in wiring.json")));

                const crossOrigin = await fetch(`${srv.url}/api/source?path=src/Shared/Validate.luau`, {
                    headers: { Origin: "http://evil.example.com" },
                });
                assert.equal(crossOrigin.status, 403);

                const crossSite = await fetch(`${srv.url}/api/source?path=src/Shared/Validate.luau`, {
                    headers: { "Sec-Fetch-Site": "cross-site" },
                });
                assert.equal(crossSite.status, 403);

                const sameSiteCrossPort = await fetch(`${srv.url}/api/source?path=src/Shared/Validate.luau`, {
                    headers: { "Sec-Fetch-Site": "same-site" },
                });
                assert.equal(sameSiteCrossPort.status, 403, "must reject same-site cross-port requests");

                const crossPortOrigin = await fetch(`${srv.url}/api/source?path=src/Shared/Validate.luau`, {
                    headers: { Origin: "http://127.0.0.1:65432" },
                });
                assert.equal(crossPortOrigin.status, 403, "must reject Origin from a different loopback port");

                const headEvents = await fetch(`${srv.url}/events`, { method: "HEAD" });
                assert.equal(headEvents.status, 200, "HEAD /events must return 200 and close immediately");
                assert.ok(
                    headEvents.headers.get("content-security-policy")?.includes("default-src 'self'"),
                    "responses must include Content-Security-Policy header",
                );

                // Scheme-relative malformed URL must return 400 without crashing the server
                const { request: httpRequest } = await import("node:http");
                const badUrlStatus = await new Promise((resolveReq, rejectReq) => {
                    const req = httpRequest(
                        {
                            host: "127.0.0.1",
                            port: srv.port,
                            method: "GET",
                            path: "//:bad",
                            headers: { Host: `127.0.0.1:${srv.port}` },
                        },
                        (res) => {
                            res.resume();
                            resolveReq(res.statusCode);
                        },
                    );
                    req.on("error", rejectReq);
                    req.end();
                });
                assert.equal(badUrlStatus, 400, "scheme-relative malformed URL must return 400 instead of crashing");

                const postMethod = await fetch(`${srv.url}/api/source?path=src/Shared/Validate.luau`, {
                    method: "POST",
                });
                assert.equal(postMethod.status, 405);
            } finally {
                await srv.close();
            }

            // MCP tool calls (9-tool parity + annotations + multi-item batching)
            const { TOOLS } = await import("../../src/mcp/tools.js");
            const { PLEXER_MCP_TOOL_CANONICAL } = await import("../../src/mcp/tool-names.js");
            const { mcpInstructions, toolSearchQuery } = await import("../../src/mcp/instructions.js");
            assert.equal(TOOLS.length, 9);
            assert.deepEqual(
                TOOLS.map((t) => t.name).sort(),
                [...PLEXER_MCP_TOOL_CANONICAL].sort(),
            );
            for (const t of TOOLS) {
                assert.equal(t.annotations?.readOnlyHint, t.name !== "plexer_health", `${t.name} readOnlyHint mismatch`);
                assert.equal(t.annotations?.destructiveHint, t.name === "plexer_health", `${t.name} destructiveHint mismatch`);
            }
            const instr = mcpInstructions();
            assert.ok(instr.length <= 1000, `mcpInstructions (${instr.length} chars) must stay concise`);
            for (const name of PLEXER_MCP_TOOL_CANONICAL) {
                assert.ok(instr.includes(name), `mcpInstructions must document ${name}`);
                assert.ok(toolSearchQuery().includes(`mcp__plexer__${name}`));
            }

            const mcpMap = await callTool(tmp, "plexer_repo_map", {});
            assert.ok(!mcpMap.isError);
            assert.ok(mcpMap.text.includes("Validate.luau") || mcpMap.text.includes("src/"));

            const mcpCalls = await callTool(tmp, "plexer_trace_calls", {
                symbol: ["Validate.check"],
                direction: "in",
                full: true,
            });
            assert.ok(!mcpCalls.isError);
            assert.ok(mcpCalls.text.includes("Kick.luau"));

            const mcpRead = await callTool(tmp, "plexer_read", {
                spans: ["Validate.luau:Validate.check", "Kick.luau:L1-L10"],
            });
            assert.equal(mcpRead.isError, false);
            assert.ok(mcpRead.text.includes("Validate.check"));
            assert.ok(mcpRead.text.includes("Kick.luau:L1-"));

            // Absolute path root inference when MCP server CWD is tmpdir()
            const mcpAbsRead = await callTool(tmpdir(), "plexer_read", {
                spans: `${join(tmp, "src", "Shared", "Validate.luau")}:L1-L6`,
            });
            assert.equal(mcpAbsRead.isError, false);
            assert.ok(mcpAbsRead.text.includes("Validate.luau:L1-"));

            const mcpMultiAsk = await callTool(tmp, "plexer_find_code", {
                query: ["validate permission check", "kick player"],
            });
            assert.equal(mcpMultiAsk.isError, false);
            assert.ok(mcpMultiAsk.text.includes("Validate.luau"));
            assert.ok(mcpMultiAsk.text.includes("Kick.luau"));

            const mcpMultiGrep = await callTool(tmp, "plexer_find_all", {
                pattern: ["Validate.check", "Kick"],
                fixed: true,
                full: true,
            });
            assert.equal(mcpMultiGrep.isError, false);
            assert.ok(mcpMultiGrep.text.includes("Validate.check"));

            execFileSync("git", ["add", "."], { cwd: tmp });
            execFileSync(
                "git",
                ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"],
                { cwd: tmp },
            );
            const validatePath = join(tmp, "src", "Shared", "Validate.luau");
            const origValidate = readFileSync(validatePath, "utf8");
            writeFileSync(validatePath, origValidate.replace("expected string", "expected valid string"));
            const mcpBlast = await callTool(tmp, "plexer_blast", {
                format: "markdown",
            });
            assert.equal(mcpBlast.isError, false);
            assert.ok(mcpBlast.text.includes("Validate.check") || mcpBlast.text.includes("Kick"));
            const mcpBlastMermaid = await callTool(tmp, "plexer_blast", {
                format: "mermaid",
            });
            assert.equal(mcpBlastMermaid.isError, false);
            assert.ok(mcpBlastMermaid.text.includes("flowchart") || mcpBlastMermaid.text.includes("graph"));
            writeFileSync(validatePath, origValidate);

            // Ensure runRetract never deletes SKILL.md through a symlinked skill directory
            const { symlinkSync } = await import("node:fs");
            const { runRetract } = await import("../../src/hosts/retract.js");
            const fakeHome = join(tmp, "fake-home");
            mkdirSync(join(fakeHome, ".gemini", "skills"), { recursive: true });
            const fakePkg = join(tmp, "fake-pkg");
            mkdirSync(fakePkg, { recursive: true });
            writeFileSync(join(fakePkg, "SKILL.md"), "# test skill\n");
            symlinkSync(fakePkg, join(fakeHome, ".gemini", "skills", "plexer"));
            runRetract(tmp, { home: fakeHome, apply: true, global: true, cache: false });
            assert.equal(existsSync(join(fakePkg, "SKILL.md")), true, "SKILL.md inside symlinked skill repo must never be deleted");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});

describe("Tokenization, Stemming, Doc Summaries, Crux Synthesis & Symbol Resolution", () => {
    it("splits acronyms and stems morphological variants deterministically", async () => {
        const { tokenize, stemToken } = await import("../../src/ask/index-file.js");
        const toks = tokenize("HTMLParser parseJSONURL camelCase");
        assert.deepEqual(toks, ["html", "parser", "parse", "jsonurl", "camel", "case"]);
        assert.equal(stemToken("validating"), stemToken("validate"));
        assert.equal(stemToken("permissions"), stemToken("permission"));
        assert.equal(stemToken("identifiers"), stemToken("identifier"));
    });

    it("extracts leading doc comments into node.summary across TS, Python, Rust, and Luau", async () => {
        await warmDepthGrammars();
        await warmGenericGrammars(["rust", "luau"]);

        const ts = extractFile(
            "src/doc.ts",
            "/** Computes a bounded residual score for ranking. */\nexport function scoreBounded(x: number): number {\n  return x;\n}\n",
        );
        const tsFn = ts.nodes.find((n) => n.name === "scoreBounded");
        assert.ok(tsFn?.summary?.includes("Computes a bounded residual score"));

        const py = extractFile(
            "pkg/doc.py",
            "def validate_token(raw: str) -> bool:\n    \"\"\"Verify cryptographic signature and expiry.\"\"\"\n    return bool(raw)\n",
        );
        const pyFn = py.nodes.find((n) => n.name === "validate_token");
        assert.ok(pyFn?.summary?.includes("Verify cryptographic signature"));

        const rs = extractGeneric(
            "src/doc.rs",
            "/// Resolves wire layout bitwidths across schema definitions.\npub fn resolve_layout(x: u32) -> u32 {\n    x + 1\n}\n",
        );
        const rsFn = rs.nodes.find((n) => n.name === "resolve_layout");
        assert.ok(rsFn?.summary?.includes("Resolves wire layout bitwidths"));

        const luau = extractGeneric(
            "src/Doc.luau",
            "local Doc = {}\n--- Checks whether the player has admin rank permission.\nfunction Doc:hasPermission(player: any): boolean\n\treturn true\nend\nreturn Doc\n",
        );
        const luauFn = luau.nodes.find((n) => n.name.includes("hasPermission"));
        assert.ok(luauFn?.summary?.includes("Checks whether the player has admin rank permission"));
    });

    it("inlines contiguous source for <=35-line top hits, emits explicit omitted-line markers on >35-line symbols, supports --full, and deduplicates formatSkeleton", async () => {
        const { formatSkeleton } = await import("../../src/ask/ask.js");
        const tmp = mkdtempSync(join(tmpdir(), "plexer-opt-test-"));
        try {
            execFileSync("git", ["init", "-q"], { cwd: tmp });
            mkdirSync(join(tmp, "src"), { recursive: true });
            const shortLines = ["export function verifyShortToken(input: string): string {"];
            for (let i = 1; i <= 12; i++) {
                shortLines.push(`  const part${i} = input.trim();`);
            }
            shortLines.push("  return part12;");
            shortLines.push("}");

            const bodyLines = ["export function processTransaction(input: string): string {"];
            for (let i = 1; i <= 90; i++) {
                if (i === 42)
                    bodyLines.push("  const verifiedSignature = verifyCryptographicHmac(input);");
                else
                    bodyLines.push(`  const step${i} = input.trim();`);
            }
            bodyLines.push("  return verifiedSignature;");
            bodyLines.push("}");
            writeFileSync(join(tmp, "src", "tx.ts"), [...shortLines, "", ...bodyLines].join("\n") + "\n");
            writeFileSync(
                join(tmp, "src", "Auth.luau"),
                "local Auth = {}\nfunction Auth:checkRank(user: any): boolean\n\treturn true\nend\nreturn Auth\n",
            );

            await buildGraph(tmp);

            // 1. Short function (<=35 lines) is inlined 100% contiguously
            const shortAsk = ask(tmp, "verifyShortToken", { source: true });
            assert.ok(shortAsk.hits[0].code.includes("1: export function verifyShortToken"));
            assert.ok(shortAsk.hits[0].code.includes("15: }"));
            assert.ok(!shortAsk.hits[0].code.includes("omitted"), "short <=35-line function must not omit interior lines");

            // 2. Long function (>35 lines) emits windowed excerpt with explicit omitted-line markers
            const compact = ask(tmp, "validating cryptographic hmac signature", { source: true });
            assert.ok(compact.hits.length > 0);
            assert.ok(compact.hits[0].code.includes("verifyCryptographicHmac"));
            assert.ok(compact.hits[0].code.includes("omitted)"), "long function excerpt must include explicit omitted-line markers");
            assert.ok(compact.hits[0].code.includes("excerpt of"));

            const full = ask(tmp, "validating cryptographic hmac signature", { source: true, full: true });
            const fullLines = full.hits[0].code.split("\n");
            assert.ok(fullLines.length >= 45, `expected full span >=45 lines, got ${fullLines.length}`);

            // 3. formatSkeleton does not emit duplicate exports (N): header
            const skelText = formatSkeleton(skeleton(tmp, "src/tx.ts"));
            assert.ok(!skelText.includes("exports ("), "formatSkeleton must not duplicate exported names in a top header");
            assert.ok(skelText.includes("processTransaction"));

            // resolveSymbol with path:symbol and Class:method
            const graph = loadGraphCached(join(tmp, "plexer"));
            const byPathSym = resolveSymbol(graph, "src/tx.ts:processTransaction");
            assert.equal(byPathSym.length, 1);
            assert.equal(byPathSym[0].name, "processTransaction");

            const byColonMethod = resolveSymbol(graph, "Auth:checkRank");
            assert.equal(byColonMethod.length, 1);
            assert.ok(byColonMethod[0].name.includes("checkRank"));

            // grepGraph per-symbol hit cap
            const grepCapped = grepGraph(graph, tmp, "step", { fixed: true, maxHitsPerSymbol: 4 });
            assert.equal(grepCapped.groups.length, 1);
            assert.equal(grepCapped.groups[0].hits.length, 4);
            assert.ok(grepCapped.groups[0].omittedHits > 15);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});

describe("Regressions: Cards, Build Config, Diff Parsing, Extensions, Programmatic API & Host Flags", () => {
    it("persists build config inside plexer/.cache/config.json without creating .plexer/ and detects Claude Code via directory presence", async () => {
        const { patchBuildConfig, readBuildConfig, buildConfigPath } = await import("../../src/util/state.js");
        const { planInit } = await import("../../src/hosts/plan.js");
        const tmp = mkdtempSync(join(tmpdir(), "plexer-cfg-plan-test-"));
        const fakeHome = mkdtempSync(join(tmpdir(), "plexer-home-test-"));
        try {
            patchBuildConfig(tmp, { includeDirs: ["vendor", "packages"] });
            assert.equal(existsSync(join(tmp, ".plexer")), false, "must not create a separate .plexer directory");
            assert.equal(buildConfigPath(tmp), join(tmp, "plexer", ".cache", "config.json"));
            assert.deepEqual(readBuildConfig(tmp)?.includeDirs, ["vendor", "packages"]);

            const planWithoutClaude = planInit(tmp, { home: fakeHome });
            const claudeAbsent = planWithoutClaude.find((h) => h.id === "claude");
            assert.equal(claudeAbsent?.detected, false, "Claude Code must not be detected when neither ~/.claude nor <repo>/.claude exists");

            mkdirSync(join(fakeHome, ".claude"), { recursive: true });
            const planWithClaude = planInit(tmp, { home: fakeHome });
            const claudePresent = planWithClaude.find((h) => h.id === "claude");
            assert.equal(claudePresent?.detected, true, "Claude Code must be detected when ~/.claude exists");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
            rmSync(fakeHome, { recursive: true, force: true });
        }
    });

    it("parses git diffs with mnemonic prefixes (w/, c/, i/) and ++ body lines without corrupting file paths", async () => {
        const { applyHunks } = await import("../../src/blast/diff.js");
        const files = [{ path: "src/foo.js", status: "modified", ranges: [], hunks: [] }];
        const rawDiff = [
            "diff --git i/src/foo.js w/src/foo.js",
            "index 1111111..2222222 100644",
            "--- i/src/foo.js",
            "+++ w/src/foo.js",
            "@@ -10,0 +11,3 @@",
            "+const x = 1;",
            "+++ header lookalike inside hunk",
            "+const y = 2;",
        ].join("\n");
        applyHunks(files, rawDiff);
        assert.equal(files[0].ranges.length, 1);
        assert.deepEqual(files[0].ranges[0], { start: 11, end: 13 });
        assert.equal(files[0].hunks[0].lines.length, 3);
    });

    it("orders card symbols by line number, filters extensions end-to-end, and supports Plexer & blastRadius(dir) contracts", async () => {
        const { blastRadius } = await import("../../src/index.js");
        const tmp = mkdtempSync(join(tmpdir(), "plexer-reg-test-"));
        try {
            execFileSync("git", ["init", "-q"], { cwd: tmp });
            execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp });
            execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp });
            mkdirSync(join(tmp, "src"), { recursive: true });
            writeFileSync(
                join(tmp, "src", "order.ts"),
                [
                    "export function earlyFn(): number {",
                    "  return 1;",
                    "}",
                    "",
                    "",
                    "",
                    "",
                    "",
                    "export function lateFn(): number {",
                    "  return earlyFn() + 1;",
                    "}",
                ].join("\n") + "\n",
            );
            writeFileSync(join(tmp, "src", "ignored.py"), "def should_ignore():\n    return 42\n");

            const engine = new Plexer();
            const buildRes = await engine.graph(tmp, { extensions: [".ts"], cards: true });
            assert.ok(buildRes.languages.includes("typescript"));
            assert.ok(!buildRes.languages.includes("python"), "extensions filter must exclude .py files");
            assert.equal(buildRes.files, 1);

            // Warm build with extensions filter must reuse cached file without re-parsing
            const warmRes = await engine.graph(tmp, { extensions: [".ts"], cards: true });
            assert.equal(warmRes.parsed, 0);
            assert.equal(warmRes.reused, 1);

            // Check card symbol ordering (earlyFn L1-L3 before lateFn L9-L11)
            const cardText = readFileSync(join(tmp, "plexer", "src", "order.md"), "utf8");
            const earlyIdx = cardText.indexOf("earlyFn");
            const lateIdx = cardText.indexOf("lateFn");
            assert.ok(earlyIdx > 0 && lateIdx > earlyIdx, "earlyFn (L1) must appear before lateFn (L9) in wiring card");

            // Programmatic Plexer methods + blastRadius(dir) overload
            const skel = engine.skeleton(tmp, "order.ts");
            assert.equal(skel.file, "src/order.ts");
            const callers = engine.callers(tmp, "earlyFn");
            assert.ok(callers[0]?.hits.some((c) => c.node.name === "lateFn"));
            const grepRes = engine.grep(tmp, "earlyFn", { fixed: true });
            assert.ok(grepRes.groups.length > 0);
            const mapRes = engine.map(tmp);
            assert.ok(mapRes.dirs.length > 0);

            execFileSync("git", ["add", "."], { cwd: tmp });
            execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: tmp });
            writeFileSync(
                join(tmp, "src", "order.ts"),
                [
                    "export function earlyFn(): number {",
                    "  return 2;",
                    "}",
                    "",
                    "",
                    "",
                    "",
                    "",
                    "export function lateFn(): number {",
                    "  return earlyFn() + 1;",
                    "}",
                ].join("\n") + "\n",
            );
            const blast1 = blastRadius(tmp, { depth: 2 });
            assert.ok(blast1.seeds.some((s) => s.name === "earlyFn"));
            const blast2 = engine.blast(tmp, { depth: 2 });
            assert.ok(blast2.seeds.some((s) => s.name === "earlyFn"));
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("honors --no-mcp / --no-hooks in runInit/runHostsInit and retracts host wiring cleanly", async () => {
        const { runInit } = await import("../../src/claude/init.js");
        const { runHostsInit } = await import("../../src/hosts/init.js");
        const { detectHosts } = await import("../../src/hosts/registry.js");
        const { runRetract } = await import("../../src/hosts/retract.js");
        const tmp = mkdtempSync(join(tmpdir(), "plexer-hosts-test-"));
        try {
            const fakeHome = join(tmp, "home");
            mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true });
            mkdirSync(join(tmp, ".github", "workflows"), { recursive: true });
            const detectedIds = detectHosts(fakeHome, tmp).map((h) => h.id);
            assert.equal(detectedIds.includes("antigravity"), true, "Antigravity ~/.gemini/config should detect antigravity");
            assert.equal(detectedIds.includes("gemini"), false, "Antigravity ~/.gemini/config alone must not false-trigger gemini");
            assert.equal(detectedIds.includes("copilot"), false, ".github/workflows alone must not false-trigger copilot");

            mkdirSync(join(tmp, ".claude"), { recursive: true });

            runInit(tmp, { mcp: false, hooks: false, global: false, build: false });
            runHostsInit(tmp, { agents: ["agents", "cursor"], mcp: false, hooks: false, global: false });
            assert.equal(existsSync(join(tmp, ".mcp.json")), false, "--no-mcp must not write .mcp.json");
            assert.equal(existsSync(join(tmp, ".cursor", "mcp.json")), false, "--no-mcp must not write .cursor/mcp.json");
            assert.equal(existsSync(join(tmp, ".claude", "helpers", "plexer-hooks.cjs")), false, "--no-hooks must not write plexer-hooks.cjs");
            const settingsObj = JSON.parse(readFileSync(join(tmp, ".claude", "settings.json"), "utf8"));
            assert.equal(settingsObj.hooks, undefined, "--no-hooks must not write hooks block into .claude/settings.json");
            assert.equal(existsSync(join(tmp, ".claude", "skills", "plexer", "SKILL.md")), true, "Claude skill should still be written");
            assert.equal(existsSync(join(tmp, "AGENTS.md")), true, "AGENTS.md instructions should still be written");
            assert.equal(existsSync(join(tmp, ".cursor", "rules", "plexer.mdc")), true, "Cursor rules should still be written");

            runRetract(tmp, { apply: true, global: false, cache: true });
            assert.equal(existsSync(join(tmp, "AGENTS.md")), false, "AGENTS.md with only plexer section must be retracted");
            assert.equal(existsSync(join(tmp, ".cursor", "rules", "plexer.mdc")), false, "Cursor rule file must be retracted");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("detects same-size/same-mtime edits in checkGraph, invalidates on .luaurc changes, and handles Luau table alias exports accurately", async () => {
        const { utimesSync, lstatSync } = await import("node:fs");
        const { extractLuau } = await import("../../src/graph/luau/extract-calls.js");
        const tmp = mkdtempSync(join(tmpdir(), "plexer-cache-luau-test-"));
        try {
            execFileSync("git", ["init", "-q"], { cwd: tmp });
            mkdirSync(join(tmp, "src", "lib"), { recursive: true });
            const targetPath = join(tmp, "src", "lib", "val.luau");
            writeFileSync(targetPath, "local M = {}\nfunction M.run()\n\treturn 1\nend\nreturn M\n");
            writeFileSync(
                join(tmp, "src", "main.luau"),
                'local Val = require("@pkg/val")\nlocal M = {}\nfunction M.start()\n\treturn Val.run()\nend\nreturn M\n',
            );
            writeFileSync(join(tmp, ".luaurc"), JSON.stringify({ aliases: { pkg: "src/other" } }));

            await buildGraph(tmp, { exportWiring: true });
            const gBefore = JSON.parse(readFileSync(join(tmp, "plexer", ".graph", "wiring.json"), "utf8"));
            assert.equal(
                gBefore.edges.some((e) => e.source.includes("main.luau") && e.target.includes("val.luau")),
                false,
                "alias points to src/other initially",
            );

            // Update .luaurc alias without touching source files: buildGraph must not skip via noSourceChanges
            writeFileSync(join(tmp, ".luaurc"), JSON.stringify({ aliases: { pkg: "src/lib" } }));
            const rebuildRes = await buildGraph(tmp, { exportWiring: true });
            assert.equal(rebuildRes.skipped, undefined, ".luaurc change must invalidate config_hash");
            const gAfter = JSON.parse(readFileSync(join(tmp, "plexer", ".graph", "wiring.json"), "utf8"));
            assert.equal(
                gAfter.edges.some((e) => e.source.includes("main.luau") && e.target.includes("val.luau")),
                true,
                "updated .luaurc alias must resolve cross-file edge",
            );

            // Same-size + same-mtime edit must still be caught by checkGraph({ strict: true })
            const st = lstatSync(targetPath);
            writeFileSync(targetPath, "local M = {}\nfunction M.run()\n\treturn 2\nend\nreturn M\n");
            utimesSync(targetPath, st.atime, st.mtime);
            const chk = await checkGraph(tmp, { strict: true });
            assert.equal(chk.ok, false, "checkGraph({ strict: true }) must hash content and detect same-size/same-mtime edit");

            // Luau table field aliasing vs nested local shadowing
            const luauSrc = [
                "local M = {}",
                "local function internalImpl(x)",
                "\treturn x + 1",
                "end",
                "function M.outer()",
                "\tlocal shadowed = function() return 0 end",
                "\treturn shadowed()",
                "end",
                "M.publicAlias = internalImpl",
                "M.other = shadowed",
                "return M",
            ].join("\n");
            const ext = extractGeneric("src/alias.luau", luauSrc);
            const pubAlias = ext.nodes.find((d) => d.name === "publicAlias");
            assert.ok(pubAlias && pubAlias.exported, "module-scope alias M.publicAlias = internalImpl must mint exported symbol");
            const shadowedDef = ext.nodes.find((d) => d.name === "shadowed");
            assert.equal(shadowedDef?.exported ?? false, false, "nested local function must not be marked exported");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("handles root-level file cards, path-disambiguated blast radius, and sessionPath sanitization", async () => {
        const { sessionPath } = await import("../../src/util/state.js");
        const { formatBlastRadius } = await import("../../src/hooks/format.js");
        const { exportViz } = await import("../../src/viz/export.js");
        const tmp = mkdtempSync(join(tmpdir(), "plexer-rootcard-test-"));
        try {
            execFileSync("git", ["init", "-q"], { cwd: tmp });
            mkdirSync(join(tmp, "src", "sub"), { recursive: true });
            writeFileSync(join(tmp, "index.ts"), "export function rootEntry(): number { return 1; }\n");
            writeFileSync(
                join(tmp, "src", "caller.ts"),
                'import { rootEntry } from "../index";\nexport function callRoot(): number { return rootEntry(); }\n',
            );
            writeFileSync(join(tmp, "src", "sub", "index.ts"), "export function subEntry(): number { return 2; }\n");

            await buildGraph(tmp, { cards: true, exportWiring: true });
            assert.equal(existsSync(join(tmp, "plexer", "index.ts.md")), true, "root index.ts card is disambiguated from INDEX.md");

            // Editing src/sub/index.ts must not report callers of root index.ts
            const w = JSON.parse(readFileSync(join(tmp, "plexer", ".graph", "wiring.json"), "utf8"));
            const subBr = formatBlastRadius(w, join(tmp, "src", "sub", "index.ts"), 8, tmp);
            assert.equal(subBr, null, "src/sub/index.ts has no callers and must not match root index.ts");
            const rootBr = formatBlastRadius(w, join(tmp, "index.ts"), 8, tmp);
            assert.ok(rootBr && rootBr.includes("callRoot"), "root index.ts blast radius includes callRoot");

            // Deleting root index.ts and rebuilding must prune plexer/index.md
            rmSync(join(tmp, "index.ts"));
            await buildGraph(tmp, { cards: true, exportWiring: true });
            assert.equal(existsSync(join(tmp, "plexer", "index.md")), false, "stale root-level file card must be pruned");

            // sessionPath sanitization
            const sp = sessionPath(tmp, "../../etc/passwd");
            assert.ok(sp.startsWith(join(tmp, "plexer", ".cache")), "sessionPath must stay inside .cache");

            // exportViz with tabs: ["code"] omits contextGraph and sets defaultTab: "code"
            const viewerDir = fileURLToPath(new URL("../../src/viewer/", import.meta.url));
            const vizOut = exportViz({
                contextDir: join(tmp, "plexer"),
                viewerDir,
                outDir: join(tmp, "viz-out"),
                repoName: "test",
                tabs: ["code"],
            });
            assert.equal(vizOut.defaultTab, "code");
            assert.equal(vizOut.contextNodes, 0);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("supports workspace federation (skeleton, partial --in, missing child check), blast co-extensive spans & base validation, and owner email exclusion", async () => {
        const { federateSkeleton, federateGrep, federateCheck, writeWorkspace } = await import("../../src/workspace/workspace.js");
        const { ownersFor } = await import("../../src/blast/owners.js");
        const { blastRadius } = await import("../../src/blast/blast.js");
        const tmp = mkdtempSync(join(tmpdir(), "plexer-ws-blast-test-"));
        try {
            const pkgA = join(tmp, "pkg-a");
            const pkgB = join(tmp, "pkg-b");
            mkdirSync(join(pkgA, "src", "onlyA"), { recursive: true });
            mkdirSync(join(pkgB, "src"), { recursive: true });
            execFileSync("git", ["init", "-q"], { cwd: pkgA });
            execFileSync("git", ["init", "-q"], { cwd: pkgB });
            writeFileSync(join(pkgA, "src", "onlyA", "a.ts"), "export function alpha(x: number): number { return x + 1; }\n");
            writeFileSync(join(pkgB, "src", "b.ts"), "export function beta(): number { return 2; }\n");

            await buildGraph(pkgA);
            await buildGraph(pkgB);
            writeWorkspace(tmp, { version: 1, children: ["pkg-a", "pkg-b"] });

            // Federated skeleton + MCP plexer_file_api + MCP plexer_read
            const skel = federateSkeleton(tmp, undefined, "pkg-a/src/onlyA/a.ts");
            assert.equal(skel.file, "pkg-a/src/onlyA/a.ts");
            assert.equal(skel.entries.length, 1);
            const mcpSkel = await callTool(tmp, "plexer_file_api", { file: ["pkg-a/src/onlyA/a.ts", "pkg-b/src/b.ts"] });
            assert.equal(mcpSkel.isError, false);
            assert.ok(mcpSkel.text.includes("alpha"));
            assert.ok(mcpSkel.text.includes("beta"));
            const mcpWsRead = await callTool(tmp, "plexer_read", { spans: ["pkg-a/src/onlyA/a.ts:alpha", "b.ts:beta"] });
            assert.equal(mcpWsRead.isError, false);
            assert.ok(mcpWsRead.text.includes("pkg-a/src/onlyA/a.ts:L1-L1"));
            assert.ok(mcpWsRead.text.includes("pkg-b/src/b.ts:L1-L1"));

            // Federated grep with --in existing only in pkg-a must not throw on pkg-b
            const fg = federateGrep(tmp, undefined, "alpha", { in: "src/onlyA" });
            assert.equal(fg.result.totalHits, 1);

            // Federated check when pkg-b graph is removed reports ok: false
            rmSync(join(pkgB, "plexer"), { recursive: true, force: true });
            const fc = await federateCheck(tmp, undefined);
            assert.equal(fc.ok, false);
            assert.deepEqual(fc.missing, ["pkg-b"]);

            // Co-extensive symbol spans in blastRadius must keep both symbols instead of dropping both
            const fakeGraph = {
                nodes: [
                    { id: "file:a.ts", name: "a.ts", kind: "file", path: "src/onlyA/a.ts", span: "L1-L5" },
                    { id: "sym:1", name: "first", kind: "function", path: "src/onlyA/a.ts", span: "L1-L3" },
                    { id: "sym:2", name: "second", kind: "function", path: "src/onlyA/a.ts", span: "L1-L3" },
                ],
                edges: [],
            };
            const br = blastRadius(fakeGraph, [{ path: "src/onlyA/a.ts", status: "modified", ranges: [{ start: 1, end: 2 }] }], "working tree");
            assert.equal(br.seeds.filter((s) => !s.wholeFile).length, 2, "co-extensive spans must not cancel each other out");

            // Invalid base ref in blastRadius(dir, { base }) must throw
            assert.throws(
                () => blastRadius(pkgA, { base: "nonexistent-ref-xyz" }),
                /base ref "nonexistent-ref-xyz" is not in this checkout/,
            );

            // ownersFor excludes by raw email and by noreply GitHub handle
            execFileSync("git", ["config", "user.name", "Alice Dev"], { cwd: pkgA });
            execFileSync("git", ["config", "user.email", "12345+alicedev@users.noreply.github.com"], { cwd: pkgA });
            execFileSync("git", ["add", "."], { cwd: pkgA });
            execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "alice commit"], { cwd: pkgA });
            const ownersAll = ownersFor(pkgA, ["src/onlyA/a.ts"]);
            assert.equal(ownersAll.length, 1);
            const ownersExcludedByEmail = ownersFor(pkgA, ["src/onlyA/a.ts"], {
                exclude: ["12345+alicedev@users.noreply.github.com"],
            });
            assert.equal(ownersExcludedByEmail.length, 0, "noreply email in exclude list must match handle-keyed owner");

            // ensureFreshGraph on a non-worktree / non-existent path must not mkdirSync .cache
            const { ensureFreshGraph } = await import("../../src/graph/refresh.js");
            await ensureFreshGraph(join(pkgA, "origin", "main"));
            assert.equal(existsSync(join(pkgA, "origin")), false, "ensureFreshGraph must not create origin/ folder for non-worktree paths");

            // CLI `plexer blast <base>` treats non-repo positional arg as --base and never creates an origin/ folder
            const cliPath = fileURLToPath(new URL("../../bin/plexer.js", import.meta.url));
            assert.throws(
                () => execFileSync(process.execPath, [cliPath, "blast", "origin/main"], { cwd: pkgA, encoding: "utf8", stdio: "pipe" }),
                /base ref "origin\/main" is not in this checkout/,
            );
            assert.equal(existsSync(join(pkgA, "origin")), false, "plexer blast origin/main must not create origin/ directory");
            const blastHeadOut = execFileSync(process.execPath, [cliPath, "blast", "HEAD", "--no-refresh"], { cwd: pkgA, encoding: "utf8" });
            assert.ok(blastHeadOut.includes("HEAD...HEAD"), "plexer blast HEAD should treat HEAD as positional base ref");
            const blastHeadWithDirOut = execFileSync(process.execPath, [cliPath, "blast", "HEAD", pkgA, "--no-refresh"], { encoding: "utf8" });
            assert.ok(blastHeadWithDirOut.includes("HEAD...HEAD"), "plexer blast <base> <dir> should accept both positional base and dir");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("enforces disjoint tier extensions, labels breadth/container languages in buildRepoMap, and resolves package version", async () => {
        const { depthExtensions, languageLabelOf } = await import("../../src/graph/extract.js");
        const { genericExtensions } = await import("../../src/graph/generic.js");
        const { containerExtensions } = await import("../../src/graph/container.js");
        const { readCurrentVersion } = await import("../../src/util/cli-meta.js");
        const { isPlexerAllowEntry } = await import("../../src/claude/settings-merge.js");

        const depthSet = new Set(depthExtensions());
        for (const ext of genericExtensions()) {
            assert.equal(depthSet.has(ext), false, `generic extension ${ext} must not collide with depth tier`);
        }
        for (const ext of containerExtensions()) {
            assert.equal(depthSet.has(ext), false, `container extension ${ext} must not collide with depth tier`);
        }

        assert.equal(languageLabelOf("src/lib.rs"), "rust");
        assert.equal(languageLabelOf("src/util.c"), "c");
        assert.equal(languageLabelOf("src/App.vue"), "vue");
        assert.equal(languageLabelOf("src/Main.luau"), "luau");

        const map = buildRepoMap({
            nodes: [
                { id: "src/lib.rs", name: "lib.rs", kind: "file", path: "src/lib.rs", span: "L1-L10" },
                { id: "src/App.vue", name: "App.vue", kind: "file", path: "src/App.vue", span: "L1-L20" },
            ],
            edges: [],
        });
        assert.deepEqual(map.totals.languages, ["rust", "vue"]);

        const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
        const pluginMeta = JSON.parse(readFileSync(new URL("../../plugin.json", import.meta.url), "utf8"));
        const releaseYml = readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8");
        assert.equal(readCurrentVersion(), pkg.version);
        assert.equal(pluginMeta.version, pkg.version, "plugin.json#version must match package.json#version");
        assert.equal(pkg.engines?.node, ">=22.13.0", "package.json#engines.node must enforce >=22.13.0");
        assert.ok(
            Array.isArray(pkg.release?.versions) && pkg.release.versions.includes("plugin.json"),
            "package.json#release.versions must include plugin.json",
        );
        assert.match(
            releaseYml,
            /uses:\s*kohltastrophe\/release@[0-9a-f]{40}\b/,
            "release.yml must pin kohltastrophe/release to a full 40-char commit SHA",
        );
        assert.match(
            releaseYml,
            /uses:\s*kohltastrophe\/release\/\.github\/workflows\/npm\.yml@[0-9a-f]{40}\b/,
            "release.yml must pin kohltastrophe/release/.github/workflows/npm.yml to a full 40-char commit SHA",
        );
        const { spawnSync } = await import("node:child_process");
        const verRun = spawnSync(
            process.execPath,
            [fileURLToPath(new URL("../../bin/plexer.js", import.meta.url)), "--version"],
            { encoding: "utf8" },
        );
        assert.equal(verRun.status, 0);
        assert.equal(verRun.stderr, "", "bin/plexer.js must not emit ExperimentalWarning on stderr");
        assert.equal(isPlexerAllowEntry("Bash(npx @plexer/cli:*)"), true);
    });

    it("supports skeleton multi-match mode (opts.allMatches, formatSkeleton, and CLI --all-matches)", async () => {
        const { formatSkeleton } = await import("../../src/ask/ask.js");
        const cliPath = fileURLToPath(new URL("../../bin/plexer.js", import.meta.url));
        const tmp = mkdtempSync(join(tmpdir(), "plexer-skel-multi-"));
        try {
            execFileSync("git", ["init", "-q"], { cwd: tmp });
            mkdirSync(join(tmp, "src", "alpha"), { recursive: true });
            mkdirSync(join(tmp, "src", "beta"), { recursive: true });
            mkdirSync(join(tmp, "src", "unique"), { recursive: true });
            writeFileSync(
                join(tmp, "src", "alpha", "handler.ts"),
                [
                    "export function handleAlphaFirst(): number {",
                    "  return 1;",
                    "}",
                    "",
                    "export function handleAlphaSecond(): number {",
                    "  return 2;",
                    "}",
                ].join("\n") + "\n",
            );
            writeFileSync(
                join(tmp, "src", "beta", "handler.ts"),
                [
                    "export function handleBeta(): string {",
                    "  return 'beta';",
                    "}",
                ].join("\n") + "\n",
            );
            writeFileSync(
                join(tmp, "src", "unique", "solo.ts"),
                "export function soloFn(): void {}\n",
            );

            await buildGraph(tmp);

            // Default (allMatches falsy) returns error when ambiguous
            const ambig = skeleton(tmp, "handler.ts");
            assert.ok(ambig.error?.includes('ambiguous path "handler.ts"'));
            assert.ok(ambig.error?.includes("src/alpha/handler.ts"));
            assert.ok(ambig.error?.includes("src/beta/handler.ts"));

            // allMatches truthy on ambiguous query returns { files, entries }
            const multi = skeleton(tmp, "handler.ts", { allMatches: true });
            assert.deepEqual(multi.files, ["src/alpha/handler.ts", "src/beta/handler.ts"]);
            assert.equal(multi.file, undefined);
            assert.deepEqual(
                multi.entries.map((e) => `${e.file}:${e.name}`),
                [
                    "src/alpha/handler.ts:handleAlphaFirst",
                    "src/alpha/handler.ts:handleAlphaSecond",
                    "src/beta/handler.ts:handleBeta",
                ],
            );

            // Single match with allMatches truthy preserves { file, entries }
            const single = skeleton(tmp, "solo.ts", { allMatches: true });
            assert.equal(single.file, "src/unique/solo.ts");
            assert.equal(single.files, undefined);
            assert.equal(single.entries.length, 1);
            assert.equal(single.entries[0].file, "src/unique/solo.ts");

            // formatSkeleton formats multi-file result with per-file headers separated by blank line
            const formatted = formatSkeleton(multi);
            assert.ok(formatted.includes("src/alpha/handler.ts — skeleton (2 symbols)"));
            assert.ok(formatted.includes("src/beta/handler.ts — skeleton (1 symbols)"));
            assert.ok(formatted.includes("\n\nsrc/beta/handler.ts — skeleton (1 symbols)\n"));

            // CLI --all-matches
            const cliOut = execFileSync(
                process.execPath,
                [cliPath, "skeleton", "handler.ts", tmp, "--all-matches", "--no-refresh"],
                { encoding: "utf8" },
            );
            assert.ok(cliOut.includes("src/alpha/handler.ts — skeleton (2 symbols)"));
            assert.ok(cliOut.includes("src/beta/handler.ts — skeleton (1 symbols)"));
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("supports callers --source, multi-symbol callers, depth-2 via provenance, grep -C, and ask --source helper/constant inlining", async () => {
        const { formatAsk } = await import("../../src/ask/ask.js");
        const cliPath = fileURLToPath(new URL("../../bin/plexer.js", import.meta.url));
        const tmp = mkdtempSync(join(tmpdir(), "plexer-oneshot-test-"));
        try {
            execFileSync("git", ["init", "-q"], { cwd: tmp });
            mkdirSync(join(tmp, "src"), { recursive: true });
            writeFileSync(
                join(tmp, "src", "scheduler.ts"),
                [
                    "const MAX_RERUNS = 100;",
                    "",
                    "function reportRunaway(name: string): void {",
                    "  console.warn('runaway:', name);",
                    "}",
                    "",
                    "function checkGuard(count: number, name: string): boolean {",
                    "  if (count > MAX_RERUNS) {",
                    "    reportRunaway(name);",
                    "    return false;",
                    "  }",
                    "  return true;",
                    "}",
                    "",
                    "export function flushQueue(name: string, count: number): boolean {",
                    "  return checkGuard(count, name);",
                    "}",
                ].join("\n") + "\n",
            );
            writeFileSync(
                join(tmp, "src", "consumer.ts"),
                [
                    "import { flushQueue } from './scheduler';",
                    "",
                    "export function ts(): void {}",
                    "",
                    "export function runTick(): void {",
                    "  flushQueue('a', 1);",
                    "  flushQueue('b', 2);",
                    "}",
                ].join("\n") + "\n",
            );
            writeFileSync(
                join(tmp, "src", "queue.js"),
                [
                    "module.exports = function (Posts) {",
                    "  Posts.shouldQueue = async function (uid, data) {",
                    "    return Boolean(uid && data);",
                    "  };",
                    "};",
                ].join("\n") + "\n",
            );

            await buildGraph(tmp);

            // CommonJS method assignment extraction
            const queueSkel = skeleton(tmp, "src/queue.js");
            assert.ok(queueSkel.entries.some((e) => e.name === "shouldQueue" && e.kind === "method"), "CommonJS Posts.shouldQueue should be extracted as a method");

            // Lexical caller fallback and filename resolution priority over extension symbol
            const lexCallersOut = execFileSync(
                process.execPath,
                [cliPath, "callers", "MAX_RERUNS", "scheduler.ts", tmp, "--no-refresh"],
                { encoding: "utf8" },
            );
            assert.ok(lexCallersOut.includes("references ← checkGuard"), "lexical caller fallback should attribute MAX_RERUNS reference to enclosing checkGuard");
            assert.ok(lexCallersOut.includes("scheduler.ts · file · src/scheduler.ts"), "filename scheduler.ts should resolve to file node rather than symbol named ts");

            // ask --source prepends MAX_RERUNS and appends same-file helpers
            const askRes = ask(tmp, "runaway infinite effect loop guard during flush", { source: true });
            const askText = formatAsk(askRes);
            assert.ok(askText.includes("MAX_RERUNS = 100"), "ask --source should include referenced module-level constant");
            assert.ok(askText.includes("checkGuard"), "ask --source should include checkGuard");
            assert.ok(askText.includes("reportRunaway"), "ask --source should include reportRunaway");

            // callers --depth 2 --source and multi-symbol callers
            const callersOut = execFileSync(
                process.execPath,
                [cliPath, "callers", "reportRunaway", "flushQueue", tmp, "--depth", "2", "--source", "--no-refresh"],
                { encoding: "utf8" },
            );
            assert.ok(callersOut.includes("via checkGuard"), "depth-2 caller should show via checkGuard provenance");
            assert.ok(callersOut.includes("flushQueue('a', 1)"), "caller with multiple call sites should quote first call");
            assert.ok(callersOut.includes("flushQueue('b', 2)"), "caller with multiple call sites should quote second call");
            assert.ok(callersOut.includes("```"), "callers --source should inline source code blocks");

            // grep -C 1 context blocks
            const grepOut = execFileSync(
                process.execPath,
                [cliPath, "grep", "reportRunaway", tmp, "--fixed", "-C", "1", "--no-refresh"],
                { encoding: "utf8" },
            );
            assert.ok(grepOut.includes("if (count > MAX_RERUNS)"), "grep -C 1 should include surrounding context line");

            // CLI ask defaults to --source ON, while --no-source omits inline source blocks
            const cliAskDefault = execFileSync(
                process.execPath,
                [cliPath, "ask", "runaway infinite effect loop guard during flush", tmp, "--no-refresh"],
                { encoding: "utf8" },
            );
            assert.ok(cliAskDefault.includes("```"), "CLI plexer ask should inline source blocks by default");
            const cliAskNoSource = execFileSync(
                process.execPath,
                [cliPath, "ask", "runaway infinite effect loop guard during flush", tmp, "--no-source", "--no-refresh"],
                { encoding: "utf8" },
            );
            assert.ok(!cliAskNoSource.includes("```"), "CLI plexer ask --no-source should omit inline source blocks");

            // Programmatic ask() without opts.source remains source: false by default
            const progAskDefault = ask(tmp, "runaway infinite effect loop guard during flush");
            assert.equal(progAskDefault.hits[0].source, undefined, "programmatic ask() defaults to source: false");

            // Variadic CLI skeleton <f1> <f2>
            const multiSkelOut = execFileSync(
                process.execPath,
                [cliPath, "skeleton", "src/scheduler.ts", "src/consumer.ts", tmp, "--no-refresh"],
                { encoding: "utf8" },
            );
            assert.ok(multiSkelOut.includes("plexer skeleton — src/scheduler.ts"), "variadic skeleton should include first file");
            assert.ok(multiSkelOut.includes("plexer skeleton — src/consumer.ts"), "variadic skeleton should include second file");

            // Variadic and semicolon-separated CLI ask <q1> <q2> with cross-query deduplication
            const multiAskOut = execFileSync(
                process.execPath,
                [cliPath, "ask", "runaway infinite effect loop guard; consumer tick flushQueue", tmp, "--no-refresh"],
                { encoding: "utf8" },
            );
            assert.ok(multiAskOut.includes('plexer ask — "runaway infinite effect loop guard"'), "multi-ask should include first query section");
            assert.ok(multiAskOut.includes('plexer ask — "consumer tick flushQueue"'), "multi-ask should include second query section");
            assert.ok(multiAskOut.includes("runTick"), "multi-ask second query should surface runTick");
            assert.ok(multiAskOut.includes("call sites ("), "ask should fuse quoted call sites onto top hits");

            // CLI read <file:Lx-Ly> and <file:symbol> [...]
            const readOut = execFileSync(
                process.execPath,
                [cliPath, "read", "scheduler.ts:L7-L13", "src/consumer.ts:runTick", tmp, "--no-refresh"],
                { encoding: "utf8" },
            );
            assert.ok(readOut.includes("src/scheduler.ts:L7-L13"), "plexer read should resolve unique basename and span");
            assert.ok(readOut.includes("8:   if (count > MAX_RERUNS)"), "plexer read should output <n>: prefixed lines");
            assert.ok(readOut.includes("src/consumer.ts:L5-L8"), "plexer read should resolve file:symbol to exact symbol span");

            // MAX_CLOSURE_NODES cap on impactOfMany with maxDepth=Infinity
            const { impactOfMany, MAX_CLOSURE_NODES } = await import("../../src/graph/traverse.js");
            assert.equal(MAX_CLOSURE_NODES, 100, "MAX_CLOSURE_NODES should be 100");
            const bigNodes = Array.from({ length: 151 }, (_, i) => ({ id: `n${i}`, name: `n${i}`, kind: "function", path: "a.ts", span: "L1-L2" }));
            const bigEdges = [];
            for (let i = 0; i < 150; i++) {
                bigEdges.push({ source: `n${i + 1}`, target: `n${i}`, relation: "calls" });
            }
            const closureHits = impactOfMany({ nodes: bigNodes, edges: bigEdges }, [bigNodes[0]], Infinity, "in");
            assert.equal(closureHits.length, MAX_CLOSURE_NODES, "impactOfMany with Infinity depth should cap at MAX_CLOSURE_NODES");

            // formatOrientation never dumps INDEX.md prose
            const { formatOrientation } = await import("../../src/hooks/format.js");
            const orient = formatOrientation("# Big Index\n" + "x".repeat(2000), 1200);
            assert.ok(!orient.includes("# Big Index"), "formatOrientation should omit INDEX.md prose");
            assert.ok(orient.length < 300, "formatOrientation should remain compact");

            // distillPromptQueries strips Steps to reproduce before splitting numbered lists
            const { distillPromptQueries } = await import("../../src/claude/hooks.js");
            const { readSession } = await import("../../src/util/state.js");
            const prPrompt = [
                "## Description",
                "Queue flushing needs a guard threshold.",
                "## Steps to Reproduce",
                "1. Open the app",
                "2. Click the button",
                "3. Wait 5 seconds",
                "## Requirements",
                "- Update `checkGuard` in `src/scheduler.ts`",
                "- Update `runTick` in `src/consumer.ts`",
            ].join("\n");
            const prQueries = distillPromptQueries(tmp, undefined, prPrompt);
            assert.ok(prQueries.some((q) => q.includes("checkGuard") || q.includes("scheduler.ts")), "distillPromptQueries should preserve Requirements after Steps to Reproduce");

            // post-edit hook deduplicates per-file blast radius within a session
            const hookPayload = JSON.stringify({
                session_id: "dedup-test-session",
                tool_name: "Edit",
                cwd: tmp,
                tool_input: { file_path: join(tmp, "src", "scheduler.ts") },
            });
            const firstPost = execFileSync(process.execPath, [cliPath, "_hook", "post-edit"], {
                input: hookPayload,
                encoding: "utf8",
                env: { ...process.env, PLEXER_POST_EDIT_HUB_MIN_CALLERS: "1" },
            });
            const firstText = JSON.parse(firstPost).hookSpecificOutput.additionalContext;
            assert.ok(firstText.includes("scheduler.ts"), "first edit should emit blast radius");
            const secondPost = execFileSync(process.execPath, [cliPath, "_hook", "post-edit"], {
                input: hookPayload,
                encoding: "utf8",
                env: { ...process.env, PLEXER_POST_EDIT_HUB_MIN_CALLERS: "1" },
            });
            assert.equal(secondPost.trim(), "", "second edit to same file in same session should suppress duplicate blast-radius dump");
            const { readAgySession: readAgySess } = await import("../../src/hooks/session.js");
            const sessState = readAgySess("dedup-test-session");
            assert.ok(
                (sessState.emittedImpactKeys ?? []).some((k) => k.includes("src/scheduler.ts")),
                "session state should record emittedImpactKeys for src/scheduler.ts",
            );

            // Variadic CLI grep with default -C 2 context
            const multiGrepOut = execFileSync(
                process.execPath,
                [cliPath, "grep", "reportRunaway", "flushQueue", tmp, "--fixed", "--no-refresh"],
                { encoding: "utf8" },
            );
            assert.ok(multiGrepOut.includes("if (count > MAX_RERUNS)"), "plexer grep should include -C 2 context by default");
            assert.ok(multiGrepOut.includes('"flushQueue" —'), "variadic plexer grep should run second pattern");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("exercises core utility, graph, context, claude, and host config hub contracts", () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-hubs-"));
        try {
            assert.equal(contentHash("abc").length, 64);
            assert.equal(toPosixPath("src/a/b.js"), "src/a/b.js");
            assert.equal(stripTrailingSlashes("src/foo///"), "src/foo");
            assert.equal(normalizePathPrefix("./src/foo/"), "src/foo");
            assert.equal(relPosix("/repo", "/repo/src/index.js"), "src/index.js");
            assert.equal(relPosix("/repo", "/repo-other/index.js"), "../repo-other/index.js");
            assert.equal(relPosix("/repo", "/repo/sub/../../other"), "../other");
            assert.equal(relPosix("/repo", "/repo//src/./file/"), "src/file");
            assert.equal(relPosix("/repo", "/repo/.hidden/.../file"), ".hidden/.../file");
            assert.equal(relPosix("/repo", "/repo/"), "");
            const bucketMap = new Map();
            pushMap(bucketMap, "k", 1);
            pushMap(bucketMap, "k", 2);
            assert.deepEqual(bucketMap.get("k"), [1, 2]);

            assert.deepEqual(spanRange("L10-L20"), { start: 10, end: 20 });
            assert.equal(spanStart("L15-L20"), 15);
            assert.deepEqual(parseSpan("src/a.js:L3-L9"), { path: "src/a.js", start: 3, end: 9 });
            assert.equal(plural(1, "item"), "1 item");
            assert.equal(plural(2, "item"), "2 items");
            assert.equal(needlesForName("Foo.bar").length, 2);

            assert.ok(claudeDistDir().endsWith("claude"));
            assert.ok(claudeScriptPath("sync-run.js").endsWith("sync-run.js"));
            assert.ok(existsSync(join(packageRootDir(), "package.json")));

            assert.equal(contextDirFor("/repo", "custom"), "/repo/custom");
            assert.equal(envTruthy("PLEXER_NONEXISTENT_FLAG_XYZ"), false);

            assert.ok(WALK_RELATIONS.has("calls"));
            const deg = computeInDegree({
                nodes: [],
                edges: [
                    { source: "a", target: "b", relation: "calls" },
                    { source: "c", target: "b", relation: "imports" },
                ],
            });
            assert.equal(deg.get("b"), 2);

            const scopes = [
                { prefix: "packages/web", label: "packages/web", markers: ["package.json"] },
                { prefix: "", label: "", markers: ["package.json"] },
            ];
            assert.equal(scopeOf("packages/web/a.ts", scopes).prefix, "packages/web");
            assert.equal(scopeLabel(""), "(root)");
            assert.ok(scopesHereClause(scopes).includes("packages/web/"));
            assert.equal(pathUnderPrefix("packages/web/a.ts", "packages/web"), true);
            assert.equal(pathUnderPrefix("packages/web-extra/a.ts", "packages/web"), false);

            const gPath = writeGraph(
                { meta: { version: 1 }, nodes: [{ id: "n1", name: "n1", body_text: "drop" }], edges: [] },
                join(tmp, "plexer"),
            );
            assert.equal(gPath, wiringPath(join(tmp, "plexer")));
            const loadedG = readGraph(gPath);
            assert.equal(loadedG.nodes[0].body_text, undefined);
            assert.equal(hasPlexerIndex(tmp), true);
            assert.equal(nearestPlexerRoot(tmp).root, tmp);
            assert.equal(isAutoBuildableRepo("/"), false);

            const ownedFile = join(tmp, "owned.txt");
            assert.equal(writeOwned("t", ownedFile, "hello").action, "created");
            assert.equal(writeOwned("t", ownedFile, "hello").action, "unchanged");
            assert.equal(isPlexerEntry({ command: "plexer-hooks.cjs" }), true);
            const mcpFile = join(tmp, "mcp.json");
            assert.equal(mergeJsonKey("mcp", mcpFile, "mcpServers", BIN_LAUNCH).action, "created");
            assert.equal(readJsonObject(mcpFile).existed, true);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("resolves import-bound calls with duplicate names/aliases, transitive JS/TS & Python barrels, tsconfig paths, package.json #imports, and typeOnly edges", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-pillar1-test-"));
        try {
            execFileSync("git", ["init", "-q"], { cwd: tmp });
            mkdirSync(join(tmp, "src", "core"), { recursive: true });
            mkdirSync(join(tmp, "src", "utils"), { recursive: true });
            mkdirSync(join(tmp, "py_pkg"), { recursive: true });

            // tsconfig with JSONC comments and path alias
            writeFileSync(
                join(tmp, "tsconfig.json"),
                [
                    "{",
                    "  // JSONC comment in tsconfig",
                    '  "compilerOptions": {',
                    '    "baseUrl": ".",',
                    '    "paths": {',
                    '      "@core/*": ["src/core/*"]',
                    "    }",
                    "  }",
                    "}",
                ].join("\n"),
            );
            writeFileSync(
                join(tmp, "package.json"),
                JSON.stringify({
                    name: "@acme/demo",
                    imports: {
                        "#utils/*": "./src/utils/*",
                    },
                }),
            );

            // Two files defining `parse` so global unique fallback would drop it without import-bound resolution
            writeFileSync(
                join(tmp, "src", "core", "parser-a.ts"),
                "export function parse(input: string): string { return input.trim(); }\n",
            );
            writeFileSync(
                join(tmp, "src", "core", "parser-b.ts"),
                "export function parse(input: string): string { return input.toLowerCase(); }\nexport function extraHelper(): number { return 7; }\n",
            );
            // Multi-hop barrel: index.ts -> sub-barrel.ts -> parser-a.ts & parser-b.ts
            writeFileSync(
                join(tmp, "src", "core", "sub-barrel.ts"),
                'export { parse as parseA } from "./parser-a";\nexport * from "./parser-b";\n',
            );
            writeFileSync(
                join(tmp, "src", "core", "index.ts"),
                'export { parseA } from "./sub-barrel";\nexport * from "./sub-barrel";\n',
            );

            writeFileSync(
                join(tmp, "src", "utils", "helper.ts"),
                "export interface ConfigShape { mode: string; }\nexport type ModeAlias = string;\nexport function formatOut(v: string): string { return v; }\n",
            );
            writeFileSync(
                join(tmp, "src", "utils", "type-only-peer.ts"),
                'import type { ConfigShape } from "./helper";\nexport function inspectType(c: ConfigShape): string { return c.mode; }\n',
            );

            writeFileSync(
                join(tmp, "src", "consumer.ts"),
                [
                    'import { parseA as runParse, extraHelper } from "@core/index";',
                    'import { formatOut } from "#utils/helper";',
                    'import type { ConfigShape } from "#utils/helper";',
                    "export function execute(cfg: ConfigShape): string {",
                    "  const n = extraHelper();",
                    '  return formatOut(runParse(cfg.mode + String(n)));',
                    "}",
                ].join("\n"),
            );

            // Python __init__.py barrel + aliased import call
            writeFileSync(
                join(tmp, "py_pkg", "impl.py"),
                "def compute_metric(x):\n    return x + 1\n",
            );
            writeFileSync(
                join(tmp, "py_pkg", "other.py"),
                "def compute_metric(x):\n    return x + 2\n",
            );
            writeFileSync(
                join(tmp, "py_pkg", "__init__.py"),
                "from .impl import compute_metric\n",
            );
            writeFileSync(
                join(tmp, "py_caller.py"),
                "from py_pkg import compute_metric as cm\n\ndef run_py():\n    return cm(10)\n",
            );

            await buildGraph(tmp, { exportWiring: true });
            const g = JSON.parse(readFileSync(join(tmp, "plexer", ".graph", "wiring.json"), "utf8"));

            const callToParseA = g.edges.find(
                (e) =>
                    e.source === "src/consumer.ts#execute" &&
                    e.target === "src/core/parser-a.ts#parse" &&
                    e.relation === "calls",
            );
            assert.ok(callToParseA, "aliased call through 2-hop barrel and @core/* path alias must resolve to parser-a.ts#parse");
            assert.equal(callToParseA.confidence, "extracted");

            const callToExtra = g.edges.find(
                (e) =>
                    e.source === "src/consumer.ts#execute" &&
                    e.target === "src/core/parser-b.ts#extraHelper" &&
                    e.relation === "calls",
            );
            assert.ok(callToExtra, "export * barrel routing must resolve extraHelper in parser-b.ts");
            assert.equal(callToExtra.confidence, "extracted");

            const callToFormatOut = g.edges.find(
                (e) =>
                    e.source === "src/consumer.ts#execute" &&
                    e.target === "src/utils/helper.ts#formatOut" &&
                    e.relation === "calls",
            );
            assert.ok(callToFormatOut, "package.json #utils/* subpath import must resolve formatOut");
            assert.equal(callToFormatOut.confidence, "extracted");

            const typeOnlyImportEdge = g.edges.find(
                (e) =>
                    e.source === "src/utils/type-only-peer.ts" &&
                    e.target === "src/utils/helper.ts" &&
                    e.relation === "imports",
            );
            assert.ok(typeOnlyImportEdge, "type-only import edge exists");
            assert.equal(typeOnlyImportEdge.typeOnly, true, "import type edge must be flagged typeOnly: true");

            const mixedImportEdge = g.edges.find(
                (e) =>
                    e.source === "src/consumer.ts" &&
                    e.target === "src/utils/helper.ts" &&
                    e.relation === "imports",
            );
            assert.ok(mixedImportEdge, "mixed runtime + type import edge exists");
            assert.equal(Boolean(mixedImportEdge.typeOnly), false, "runtime import to same file must clear typeOnly");

            const pyCallEdge = g.edges.find(
                (e) =>
                    e.source === "py_caller.py#run_py" &&
                    e.target === "py_pkg/impl.py#compute_metric" &&
                    e.relation === "calls",
            );
            assert.ok(pyCallEdge, "Python __init__.py barrel + aliased from-import call must resolve to py_pkg/impl.py#compute_metric");
            assert.equal(pyCallEdge.confidence, "extracted");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("guards grep against ReDoS, hints on git-ignored matches, and integrates temporal coupling, churn, companion tests, and layer rules", async () => {
        const { compileSafeUserRegex } = await import("../../src/search/user-regexp.js");
        const { zeroHitNote } = await import("../../src/search/grep-cli.js");
        const { analyzeGitHistory, untouchedCoChanges } = await import("../../src/util/git-history.js");
        const { linkTestsForGraph } = await import("../../src/context/test-links.js");
        const { blastRadiusIn } = await import("../../src/blast/blast.js");
        const { textReport, markdownReport } = await import("../../src/blast/render.js");
        const { formatRepoMap } = await import("../../src/graph/map.js");

        assert.throws(
            () => compileSafeUserRegex("(a+)+$"),
            /catastrophic backtracking/,
            "nested repeating quantifier must throw SyntaxError",
        );
        assert.ok(compileSafeUserRegex("^[a-zA-Z0-9_]+$").test("valid_ident_1"));

        const tmp = mkdtempSync(join(tmpdir(), "plexer-pillar3-test-"));
        try {
            execFileSync("git", ["init", "-q"], { cwd: tmp });
            execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: tmp });
            execFileSync("git", ["config", "user.name", "Dev"], { cwd: tmp });

            writeFileSync(join(tmp, ".gitignore"), "dist/\n");
            mkdirSync(join(tmp, "dist"), { recursive: true });
            writeFileSync(join(tmp, "dist", "bundle.js"), "const SECRET_DIST_MARKER = 999;\n");

            mkdirSync(join(tmp, "src", "client"), { recursive: true });
            mkdirSync(join(tmp, "src", "server"), { recursive: true });
            mkdirSync(join(tmp, "test"), { recursive: true });

            // Commit 1..3: src/client/view.ts and src/server/rpc.ts co-change together without static import
            for (let i = 1; i <= 3; i++) {
                writeFileSync(
                    join(tmp, "src", "client", "view.ts"),
                    `export function renderView(): number { return ${i}; }\n`,
                );
                writeFileSync(
                    join(tmp, "src", "server", "rpc.ts"),
                    `export function handleRpc(): number { return ${i * 10}; }\n`,
                );
                writeFileSync(
                    join(tmp, "test", "view.test.ts"),
                    `// companion test for view.ts by stem\nexport function testRenderView() { return ${i}; }\n`,
                );
                execFileSync("git", ["add", "."], { cwd: tmp });
                execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", `sync view and rpc ${i}`], { cwd: tmp });
            }

            // Now modify ONLY src/client/view.ts and add an illegal import to src/server/rpc.ts to test layer_rules
            writeFileSync(
                join(tmp, "src", "client", "view.ts"),
                'import { handleRpc } from "../server/rpc";\nexport function renderView(): number { return handleRpc() + 1; }\n',
            );

            await buildGraph(tmp, { exportWiring: true });
            const g = JSON.parse(readFileSync(join(tmp, "plexer", ".graph", "wiring.json"), "utf8"));

            // 1. Grep git-ignored zero-hit diagnostic
            const grepRes = grepGraph(g, tmp, "SECRET_DIST_MARKER");
            assert.equal(grepRes.totalHits, 0);
            assert.ok(grepRes.ignoredDirs?.includes("dist/"), "grepGraph must detect match in git-ignored dist/");
            assert.ok(zeroHitNote(grepRes).includes("dist/"), "zeroHitNote must mention git-ignored dist/");

            // 2. Test-companion linking
            const tLinks = linkTestsForGraph(g);
            const viewTests = tLinks.testsForSymbol("src/client/view.ts#renderView", "src/client/view.ts", true);
            assert.ok(
                viewTests.some((t) => t.testFile === "test/view.test.ts" && t.kind === "stem_companion"),
                "view.test.ts must link to src/client/view.ts via stem_companion",
            );

            // 3. Git temporal coupling & churn
            const hist = analyzeGitHistory(tmp, join(tmp, "plexer"), { noCache: true });
            assert.equal(hist.files["src/client/view.ts"]?.commits, 3);
            const untouched = untouchedCoChanges(hist, ["src/client/view.ts"], g);
            const rpcPartner = untouched.find((u) => u.partner === "src/server/rpc.ts");
            assert.ok(rpcPartner, "untouchedCoChanges finds src/server/rpc.ts");
            assert.equal(rpcPartner.couplingRatio, 1);

            // 4. Blast radius with co-changes, companion tests, and layer_rules
            mkdirSync(join(tmp, "plexer", ".health"), { recursive: true });
            writeFileSync(
                join(tmp, "plexer", ".health", "config.json"),
                JSON.stringify({
                    layer_rules: [
                        {
                            from: "src/client/**",
                            to: "src/server/**",
                            allowTypeOnly: true,
                            reason: "Client must not directly import server implementation",
                        },
                    ],
                }),
            );
            const blast = blastRadiusIn(
                g,
                join(tmp, "plexer"),
                [{ path: "src/client/view.ts", status: "M", additions: 2, deletions: 1, ranges: [{ start: 1, end: 2 }], preview: [] }],
                "working tree",
                2,
                { rootDir: tmp },
            );
            assert.ok(blast.coChanges?.some((c) => c.partner === "src/server/rpc.ts"), "blast includes untouched co-change partner");
            assert.ok(blast.layerViolations?.length === 1, "blast detects client -> server layer rule violation");
            assert.ok(
                blast.areas[0]?.testFiles.includes("test/view.test.ts"),
                "blast area links stem-companion test file test/view.test.ts",
            );
            const md = markdownReport(blast);
            const txt = textReport(blast);
            assert.ok(md.includes("src/server/rpc.ts") && txt.includes("src/server/rpc.ts"), "reports render co-change warnings");
            assert.ok(md.includes("Layer boundary violations") && txt.includes("Layer boundary violations"), "reports render layer violations");

            // 5. Repo map with churn hotspots + SDK callers depth validation
            const repoMapWithChurn = buildRepoMap(g, { gitHistory: hist });
            assert.ok(repoMapWithChurn.churnHotspots?.length > 0, "buildRepoMap computes churnHotspots when gitHistory provided");
            assert.ok(formatRepoMap(repoMapWithChurn).includes("churn hotspots:"), "formatRepoMap renders churn hotspots line");

            const px = new Plexer();
            assert.throws(
                () => px.callers(tmp, "renderView", { depth: 0 }),
                RangeError,
                "Plexer.prototype.callers must throw RangeError on invalid depth: 0",
            );
            const mapViaSdk = px.map(tmp, { churn: true });
            assert.ok(mapViaSdk.churnHotspots?.length > 0, "px.map({ churn: true }) populates churnHotspots");

            // 6. readSpans path traversal / dot-path guard & upsertSection orphan <!-- plexer:start --> preservation
            const { readSpans } = await import("../../src/ask/ask.js");
            const traversalRes = readSpans(tmp, ["../../../etc/hosts:L1-L5", ".env:L1-L5", ".git/config:L1-L5"]);
            assert.equal(traversalRes.blocks.length, 3);
            for (const blk of traversalRes.blocks) {
                assert.ok(blk.error, "readSpans must return an error block for path traversal or dot/sensitive paths");
                assert.equal(blk.lines, undefined, "readSpans must not read lines from restricted paths");
            }
            const untrustedMcpRead = await callTool(join(tmp, "src"), "plexer_read", {
                dir: "/etc",
                spans: "hosts:L1-L5",
            });
            assert.equal(untrustedMcpRead.isError, true, "MCP plexer_read must reject unindexed untrusted roots");

            const { upsertSection } = await import("../../src/hosts/sections.js");
            const orphanMd = join(tmp, "ORPHAN_AGENTS.md");
            writeFileSync(orphanMd, "# Project Header\n<!-- plexer:start -->\n## User Custom Rules\nKeep this section safe.\n", "utf8");
            upsertSection(orphanMd, "plexer body v1");
            upsertSection(orphanMd, "plexer body v2");
            const afterOrphan = readFileSync(orphanMd, "utf8");
            assert.ok(afterOrphan.includes("plexer body v2"), "upsertSection updates fenced body");
            assert.ok(afterOrphan.includes("## User Custom Rules\nKeep this section safe."), "upsertSection preserves user text after orphan start marker across consecutive runs");

            // 7. Third-party repository security regressions (POSIX .\ dotfile, workspace.json traversal, stepLuauBlockDepth ReDoS)
            const { isSensitiveOrDotPath } = await import("../../src/util/spans.js");
            assert.equal(isSensitiveOrDotPath(".\\env"), true, "POSIX .\\env dotfile must be blocked");
            assert.equal(isSensitiveOrDotPath(".\\\\secret"), true, "POSIX .\\\\secret dotfile must be blocked");

            const { readWorkspace, writeWorkspace } = await import("../../src/workspace/workspace.js");
            writeWorkspace(tmp, { version: 1, children: ["../outside-repo", "/etc", ".hidden"] });
            assert.equal(readWorkspace(tmp), null, "readWorkspace must reject path-traversal and dot-prefixed children");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("covers stemToken protected roots, Turn-0 gating/dedup, near-match hints, multi-lang exports/shadowing/typeOnly, and SDK parity", async () => {
        const { stemToken } = await import("../../src/ask/index-file.js");
        const { cleanPromptBoilerplate, isSyntheticOrMetaPrompt } = await import("../../src/claude/hooks.js");
        const { readSpans } = await import("../../src/ask/ask.js");
        const { formatRepoMap } = await import("../../src/graph/map.js");
        const { runHealthScan } = await import("../../src/index.js");

        // 1. Protected roots & morphological equivalence in stemToken
        for (const [word, pluralForm, expected] of [
            ["string", "strings", "string"],
            ["spring", "springs", "spring"],
            ["number", "numbers", "number"],
            ["buffer", "buffers", "buffer"],
            ["header", "headers", "header"],
            ["footer", "footers", "footer"],
            ["integer", "integers", "integer"],
            ["render", "rendering", "render"],
            ["filter", "filtering", "filter"],
            ["trigger", "triggering", "trigger"],
        ]) {
            assert.equal(stemToken(word), expected, `stemToken(${word}) should equal ${expected}`);
            assert.equal(stemToken(pluralForm), expected, `stemToken(${pluralForm}) should equal ${expected}`);
        }

        // 2. Multi-slash command stripping & meta-prompt gating
        assert.equal(
            cleanPromptBoilerplate("/plan /grill-me Fix checkGuard in src/scheduler.ts"),
            "Fix checkGuard in src/scheduler.ts",
        );
        assert.equal(isSyntheticOrMetaPrompt("What is the status of the project?"), true);
        assert.equal(isSyntheticOrMetaPrompt("Can you run the tests and commit the changes?"), true);
        assert.equal(isSyntheticOrMetaPrompt("Fix checkGuard in src/scheduler.ts when count exceeds MAX_RERUNS"), false);

        const tmp = mkdtempSync(join(tmpdir(), "plexer-parity-"));
        try {
            mkdirSync(join(tmp, "src", "pkgA"), { recursive: true });
            mkdirSync(join(tmp, "src", "pkgB"), { recursive: true });
            mkdirSync(join(tmp, "src", "pkgC"), { recursive: true });
            mkdirSync(join(tmp, "src", "rust", "sub"), { recursive: true });
            mkdirSync(join(tmp, "src", "c"), { recursive: true });
            mkdirSync(join(tmp, "src", "luau"), { recursive: true });
            mkdirSync(join(tmp, "test"), { recursive: true });

            writeFileSync(
                join(tmp, "src", "pkgA", "index.ts"),
                [
                    "export function computeAlpha(value: number): number {",
                    "  return value + 1;",
                    "}",
                    "export function shadowedCaller({ computeAlpha }: { computeAlpha: (n: number) => number }): number {",
                    "  return computeAlpha(5);",
                    "}",
                ].join("\n") + "\n",
            );
            writeFileSync(
                join(tmp, "src", "pkgB", "index.ts"),
                [
                    "import { computeAlpha } from '../pkgA/index';",
                    "export function computeBeta(n: number): number {",
                    "  return computeAlpha(n) * 2;",
                    "}",
                    "export function localShadow({ computeAlpha }: { computeAlpha: (n: number) => number }): number {",
                    "  return computeAlpha(10);",
                    "}",
                ].join("\n") + "\n",
            );
            writeFileSync(
                join(tmp, "src", "pkgC", "entry.ts"),
                "import { computeBeta } from '../pkgB/index';\nexport function runEntry() { return computeBeta(7); }\n",
            );
            writeFileSync(
                join(tmp, "test", "alpha.test.ts"),
                "import { computeBeta } from '../src/pkgB/index';\nexport function testBeta() { return computeBeta(3); }\n",
            );

            // Rust pub/private visibility + self:: / super:: module resolution
            writeFileSync(
                join(tmp, "src", "rust", "mod.rs"),
                [
                    "mod sub;",
                    "use self::sub::sub_helper;",
                    "pub fn root_api() -> i32 { sub_helper() }",
                    "fn private_helper() -> i32 { 1 }",
                ].join("\n") + "\n",
            );
            writeFileSync(
                join(tmp, "src", "rust", "sub", "mod.rs"),
                [
                    "use super::root_api;",
                    "pub(crate) fn sub_helper() -> i32 { 42 }",
                    "pub fn call_parent() -> i32 { root_api() }",
                ].join("\n") + "\n",
            );

            // C non-static vs static visibility
            writeFileSync(
                join(tmp, "src", "c", "codec.c"),
                [
                    "static int internal_step(int x) { return x + 1; }",
                    "int public_encode(int x) { return internal_step(x); }",
                ].join("\n") + "\n",
            );

            // Luau type-only require vs runtime require
            writeFileSync(
                join(tmp, "src", "luau", "Types.luau"),
                "--!strict\nexport type Options = { retries: number }\nreturn {}\n",
            );
            writeFileSync(
                join(tmp, "src", "luau", "Worker.luau"),
                [
                    "--!strict",
                    "local Types = require(script.Parent.Types)",
                    "local Worker = {}",
                    "function Worker.run(opts: Types.Options): number",
                    "  return opts.retries",
                    "end",
                    "return Worker",
                ].join("\n") + "\n",
            );

            await buildGraph(tmp);
            const g = loadGraphCached(join(tmp, "plexer"));
            const cliPath = join(packageRootDir(), "bin", "plexer.js");

            // 3. Destructuring parameter shadowing does not fabricate cross-file calls
            const alphaNode = g.nodes.find((n) => n.name === "computeAlpha" && n.path === "src/pkgA/index.ts");
            const betaNode = g.nodes.find((n) => n.name === "computeBeta" && n.path === "src/pkgB/index.ts");
            const shadowNode = g.nodes.find((n) => n.name === "localShadow" && n.path === "src/pkgB/index.ts");
            assert.ok(alphaNode && betaNode && shadowNode);
            assert.ok(
                g.edges.some((e) => e.source === betaNode.id && e.target === alphaNode.id && e.relation === "calls"),
                "computeBeta should have a real call edge to computeAlpha",
            );
            assert.ok(
                !g.edges.some((e) => e.source === shadowNode.id && e.target === alphaNode.id && e.relation === "calls"),
                "destructured parameter { computeAlpha } in localShadow must not create a false cross-file call edge",
            );

            // 4. Rust & C visibility + Rust self::/super:: resolution + Luau typeOnly edge
            const rustPub = g.nodes.find((n) => n.name === "root_api" && n.path === "src/rust/mod.rs");
            const rustPriv = g.nodes.find((n) => n.name === "private_helper" && n.path === "src/rust/mod.rs");
            const rustSub = g.nodes.find((n) => n.name === "sub_helper" && n.path === "src/rust/sub/mod.rs");
            const rustCallParent = g.nodes.find((n) => n.name === "call_parent" && n.path === "src/rust/sub/mod.rs");
            assert.equal(rustPub?.exported, true, "Rust pub fn should be exported");
            assert.equal(rustPriv?.exported, false, "Rust private fn should not be exported");
            assert.equal(rustSub?.exported, true, "Rust pub(crate) fn should be marked module-visible/exported");
            assert.ok(
                g.edges.some((e) => e.source === rustPub.id && e.target === rustSub.id && e.relation === "calls"),
                "Rust use self::sub::sub_helper should resolve call edge",
            );
            assert.ok(
                g.edges.some((e) => e.source === rustCallParent.id && e.target === rustPub.id && e.relation === "calls"),
                "Rust use super::root_api should resolve call edge",
            );

            const cPub = g.nodes.find((n) => n.name === "public_encode" && n.path === "src/c/codec.c");
            const cStatic = g.nodes.find((n) => n.name === "internal_step" && n.path === "src/c/codec.c");
            assert.equal(cPub?.exported, true, "C non-static function should be exported");
            assert.equal(cStatic?.exported, false, "C static function should not be exported");

            const luauWorkerFile = g.nodes.find((n) => n.kind === "file" && n.path === "src/luau/Worker.luau");
            const luauTypesFile = g.nodes.find((n) => n.kind === "file" && n.path === "src/luau/Types.luau");
            const luauImportEdge = g.edges.find(
                (e) => e.source === luauWorkerFile?.id && e.target === luauTypesFile?.id && e.relation === "imports",
            );
            assert.ok(luauImportEdge, "Luau Worker.luau should have imports edge to Types.luau");
            assert.equal(luauImportEdge.typeOnly, true, "Luau require used only in type annotations should set typeOnly: true");

            // 5. Near-match recovery hints across readSpans, skeleton, callers CLI, and MCP
            const missSpan = readSpans(tmp, ["src/pkgA/index.ts:computeAlpa"]);
            assert.ok(missSpan.blocks[0]?.error?.includes("did you mean:"), "readSpans symbol miss should suggest computeAlpha");
            const skelExt = skeleton(tmp, "src/pkgA/index");
            assert.equal(skelExt.file, "src/pkgA/index.ts", "skeleton should auto-complete unambiguous bare extensionless stem");
            const skelMiss = skeleton(tmp, "src/pkgA/indx.ts");
            assert.ok(skelMiss.note?.includes("did you mean:"), "skeleton file miss should suggest near path");

            let callersMissOut = "";
            try {
                execFileSync(process.execPath, [cliPath, "callers", "computeAlpa", tmp, "--no-refresh"], {
                    encoding: "utf8",
                    stdio: ["ignore", "pipe", "pipe"],
                });
            } catch (err) {
                callersMissOut = `${err.stdout || ""}${err.stderr || ""}`;
            }
            assert.ok(callersMissOut.includes("did you mean:") && callersMissOut.includes("computeAlpha"), "CLI callers miss should suggest computeAlpha");

        const { agySessionPath, readAgySession } = await import("../../src/hooks/session.js");
        const metaSid = `meta-s1-${Date.now()}`;
        const agySid = `agy-rel-dedup-${Date.now()}`;
        try {
            // 6. Non-code Turn-0 hook emits 0 tokens & repo-relative Antigravity post-edit dedup distinguishes same-basename files
            const metaHookOut = execFileSync(process.execPath, [cliPath, "_hook", "prompt"], {
                input: JSON.stringify({ session_id: metaSid, cwd: tmp, prompt: "What is the status of the project?" }),
                encoding: "utf8",
            });
            assert.equal(metaHookOut.trim(), "", "non-code status prompt should emit 0 Turn-0 hook tokens");

            const claudeEditA = execFileSync(process.execPath, [cliPath, "_hook", "post-edit"], {
                input: JSON.stringify({
                    session_id: "claude-rel-dedup",
                    tool_name: "Edit",
                    cwd: tmp,
                    tool_input: { file_path: join(tmp, "src", "pkgA", "index.ts") },
                }),
                encoding: "utf8",
                env: { ...process.env, PLEXER_POST_EDIT_HUB_MIN_CALLERS: "1" },
            });
            const claudeEditB = execFileSync(process.execPath, [cliPath, "_hook", "post-edit"], {
                input: JSON.stringify({
                    session_id: "claude-rel-dedup",
                    tool_name: "Edit",
                    cwd: tmp,
                    tool_input: { file_path: join(tmp, "src", "pkgB", "index.ts") },
                }),
                encoding: "utf8",
                env: { ...process.env, PLEXER_POST_EDIT_HUB_MIN_CALLERS: "1" },
            });
            assert.ok(claudeEditA.includes("src/pkgA/index.ts"), "first edit to pkgA/index.ts should emit blast radius");
            assert.ok(claudeEditB.includes("src/pkgB/index.ts"), "editing pkgB/index.ts must not collide with pkgA/index.ts basename");

            execFileSync(process.execPath, [cliPath, "_hook", "agy-post-edit"], {
                input: JSON.stringify({
                    sessionId: agySid,
                    workspacePaths: [tmp],
                    tool_name: "edit_file",
                    tool_input: { Path: join(tmp, "src", "pkgA", "index.ts") },
                }),
                encoding: "utf8",
                env: { ...process.env, PLEXER_POST_EDIT_HUB_MIN_CALLERS: "1" },
            });
            execFileSync(process.execPath, [cliPath, "_hook", "agy-post-edit"], {
                input: JSON.stringify({
                    sessionId: agySid,
                    workspacePaths: [tmp],
                    tool_name: "edit_file",
                    tool_input: { Path: join(tmp, "src", "pkgB", "index.ts") },
                }),
                encoding: "utf8",
                env: { ...process.env, PLEXER_POST_EDIT_HUB_MIN_CALLERS: "1" },
            });
            const agySaved = readAgySession(agySid);
            assert.ok(
                (agySaved.emittedImpactKeys ?? []).some((k) => k.includes("src/pkgA/index.ts"))
                && (agySaved.emittedImpactKeys ?? []).some((k) => k.includes("src/pkgB/index.ts")),
                "Antigravity post-edit should record distinct repo-relative paths for same-basename files",
            );
        } finally {
            rmSync(agySessionPath(metaSid), { force: true });
            rmSync(agySessionPath(agySid), { force: true });
        }

            // 7. SDK parity: includeCoupling, includeTests, healthAsync
            const mapCoupled = buildRepoMap(g, { includeCoupling: true });
            assert.ok(Array.isArray(mapCoupled.coupling) && mapCoupled.coupling.length > 0, "includeCoupling populates coupling");
            assert.ok(formatRepoMap(mapCoupled).includes("coupling:"), "formatRepoMap renders coupling");

            const px = new Plexer();
            const callersNoTests = px.callers(tmp, "computeBeta");
            const callersWithTests = px.callers(tmp, "computeBeta", { includeTests: true });
            assert.equal(callersNoTests[0].tests, undefined, "px.callers omits tests array by default");
            assert.ok(callersWithTests[0].tests?.some((t) => t.path === "test/alpha.test.ts"), "px.callers({ includeTests: true }) populates companion/caller tests");

            const sdkHealth = await px.health(tmp, { stateless: true });
            const rootHealth = await runHealthScan(tmp, { stateless: true });
            assert.equal(typeof sdkHealth.score?.objective, "number");
            assert.equal(typeof rootHealth.score?.objective, "number");

            // 8. Linked git worktree & submodule resolveGitExcludePath regression check
            const { resolveGitExcludePath } = await import("../../src/util/state.js");
            const wtTmp = mkdtempSync(join(tmpdir(), "plexer-wt-"));
            try {
                const mainRepo = join(wtTmp, "main");
                const commonGit = join(mainRepo, ".git");
                const wtGitDir = join(commonGit, "worktrees", "wt1");
                const wtRoot = join(wtTmp, "wt1");
                mkdirSync(join(commonGit, "info"), { recursive: true });
                mkdirSync(wtGitDir, { recursive: true });
                mkdirSync(wtRoot, { recursive: true });
                writeFileSync(join(wtRoot, ".git"), `gitdir: ../main/.git/worktrees/wt1\n`);
                writeFileSync(join(wtGitDir, "commondir"), `../..\n`);
                assert.equal(resolveGitExcludePath(wtRoot), join(commonGit, "info", "exclude"));

                const subRoot = join(wtTmp, "sub");
                const subGitDir = join(subRoot, ".git-sub");
                mkdirSync(join(subGitDir, "info"), { recursive: true });
                writeFileSync(join(subRoot, ".git"), `gitdir: .git-sub\n`);
                assert.equal(resolveGitExcludePath(subRoot), join(subGitDir, "info", "exclude"));

                // 9. ask() on an unbuilt directory returns empty AskResult without throwing
                const emptyAsk = ask(wtTmp, "where is main");
                assert.equal(emptyAsk.mode, "empty");
                assert.deepEqual(emptyAsk.hits, []);
                assert.ok(emptyAsk.note?.includes("no wiring graph"));
            } finally {
                rmSync(wtTmp, { recursive: true, force: true });
            }
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});

describe("Pooled Span Budgets, Untyped Member Resolution, & Turn-0 Hook Gates", () => {
    const cliPath = join(packageRootDir(), "bin", "plexer.js");

    it("coalesces overlapping spans and pools readSpans up to 9 KB without 45-line chopping", async () => {
        const { readSpans, formatReadSpans } = await import("../../src/ask/ask.js");
        const tmp = mkdtempSync(join(tmpdir(), "plexer-readpool-"));
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            const makeLines = (prefix, count, padLen = 8) =>
                Array.from(
                    { length: count },
                    (_, i) => `export const ${prefix}_${i + 1} = "${"x".repeat(padLen)}_${i + 1}";`,
                ).join("\n") + "\n";

            writeFileSync(join(tmp, "src", "a.ts"), makeLines("alpha", 25));
            writeFileSync(join(tmp, "src", "b.ts"), makeLines("bravo", 25));
            writeFileSync(join(tmp, "src", "c.ts"), makeLines("charlie", 25));
            writeFileSync(join(tmp, "src", "d.ts"), makeLines("delta", 130));
            writeFileSync(join(tmp, "src", "huge1.ts"), makeLines("hugeOne", 180, 56));
            writeFileSync(join(tmp, "src", "huge2.ts"), makeLines("hugeTwo", 180, 56));

            await buildGraph(tmp, { force: true });

            // 1. 4 spans where 3 are short (20L) and 1 is 120L: d.ts:L1-L120 must NOT chop at 45 lines
            const res4 = readSpans(tmp, ["src/a.ts:L1-L20", "src/b.ts:L1-L20", "src/c.ts:L1-L20", "src/d.ts:L1-L120"]);
            const dBlock = res4.blocks.find((b) => b.file === "src/d.ts");
            assert.ok(dBlock, "d.ts block present");
            assert.equal(dBlock.span, "L1-L120", "120-line span should not be chopped to 45 lines when siblings are small");
            assert.equal(dBlock.truncated, false);
            assert.ok(formatReadSpans(res4).includes("120:"), "formatted output includes 120:");

            // 2. Overlapping / adjacent same-file spans coalesce into 1 contiguous block
            const coalesced = readSpans(tmp, ["src/d.ts:L46-L120", "src/d.ts:L1-L85"]);
            assert.equal(coalesced.blocks.length, 1, "overlapping spans in same file coalesce into 1 block");
            assert.equal(coalesced.blocks[0].span, "L1-L120");

            // 3. Oversized multi-span batch stays within ~9.2 KB by default, and --full bypasses cap
            const capped = readSpans(tmp, ["src/huge1.ts:L1-L170", "src/huge2.ts:L1-L170"]);
            const cappedTxt = formatReadSpans(capped);
            assert.ok(
                Buffer.byteLength(cappedTxt, "utf8") <= 9200,
                `pooled readSpans should stay <= 9200B, got ${Buffer.byteLength(cappedTxt, "utf8")}B`,
            );
            assert.ok(capped.blocks.some((b) => b.truncated), "at least one oversized block marks truncated");

            const uncappedCli = execFileSync(
                process.execPath,
                [cliPath, "read", "src/huge1.ts:L1-L170", "src/huge2.ts:L1-L170", "--full"],
                { cwd: tmp, encoding: "utf8" },
            );
            assert.ok(uncappedCli.includes("hugeOne_170") && uncappedCli.includes("hugeTwo_170"), "--full returns full spans");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("caps multi-pattern grep stdout below 9.2 KB and condenses missed patterns in mixed batches", async () => {
        const { spawnSync } = await import("node:child_process");
        const tmp = mkdtempSync(join(tmpdir(), "plexer-grepbudget-"));
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            for (let f = 1; f <= 8; f++) {
                const body = Array.from({ length: 40 }, (_, i) => {
                    const tag = `PAT_${(i % 5) + 1}`;
                    return `export function fn_${f}_${i}() { return "${tag}_${"payload_".repeat(8)}${f}_${i}"; }`;
                }).join("\n");
                writeFileSync(join(tmp, "src", `mod${f}.ts`), `${body}\n`);
            }
            await buildGraph(tmp, { force: true });

            const run = spawnSync(
                process.execPath,
                [cliPath, "grep", "PAT_1", "PAT_2", "PAT_3", "PAT_4", "PAT_5", "NEVER_MATCHES_XYZ"],
                { cwd: tmp, encoding: "utf8" },
            );
            assert.equal(run.status, 0);
            assert.ok(
                Buffer.byteLength(run.stdout, "utf8") <= 9200,
                `multi-pattern grep stdout should stay <= 9200B, got ${Buffer.byteLength(run.stdout, "utf8")}B`,
            );
            assert.ok(
                run.stderr.includes('no hits in 8 indexed files for: "NEVER_MATCHES_XYZ"'),
                `expected condensed stderr miss line, got: ${run.stderr}`,
            );
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("resolves unique untyped .method() / :Method() calls as inferred and surfaces unlinked ambiguous call sites in callers", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-untyped-member-"));
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            writeFileSync(
                join(tmp, "src", "authConfig.ts"),
                [
                    "export class AuthConfig {",
                    "    shouldRunCleanup(): boolean { return true; }",
                    "    get(key: string): string { return key; }",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(tmp, "src", "server.ts"),
                [
                    'import { AuthConfig } from "./authConfig";',
                    "export function bootServer(cfg: any) {",
                    "    const ok = cfg.authentication.shouldRunCleanup();",
                    "    const v = cfg.map.get('k');",
                    "    return ok ? v : AuthConfig.name;",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(tmp, "src", "busA.ts"),
                [
                    "export class BusA {",
                    "    dispatchAuditPayload(ev: string) { return ev; }",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(tmp, "src", "busB.ts"),
                [
                    "export class BusB {",
                    "    dispatchAuditPayload(ev: string) { return ev.toUpperCase(); }",
                    "}",
                    "export function runTypedBusB() {",
                    "    const b = new BusB();",
                    "    return b.dispatchAuditPayload('typed');",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(tmp, "src", "untypedDispatcher.ts"),
                [
                    "export function forwardUntyped(bus: any) {",
                    "    return bus.dispatchAuditPayload('untyped');",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(tmp, "src", "SnapshotStore.luau"),
                [
                    "local SnapshotStore = {}",
                    "SnapshotStore.__index = SnapshotStore",
                    "function SnapshotStore:reconcileSnapshot( rev )",
                    "\treturn rev",
                    "end",
                    "function SnapshotStore:Destroy()",
                    "end",
                    "return SnapshotStore",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(tmp, "src", "ClientRunner.luau"),
                [
                    "local ClientRunner = {}",
                    "function ClientRunner.step(session)",
                    "\tsession.store:reconcileSnapshot(1)",
                    "\tsession.part:Destroy()",
                    "end",
                    "return ClientRunner",
                    "",
                ].join("\n"),
            );

            await buildGraph(tmp, { exportWiring: true });
            const g = readGraph(wiringPath(contextDirFor(tmp)));
            const byId = new Map(g.nodes.map((n) => [n.id, n]));

            // 1. Chained untyped TS call cfg.authentication.shouldRunCleanup() -> AuthConfig.shouldRunCleanup (inferred)
            const cleanupNode = g.nodes.find((n) => n.name === "AuthConfig.shouldRunCleanup" || n.name === "shouldRunCleanup");
            assert.ok(cleanupNode, "AuthConfig.shouldRunCleanup node extracted");
            const inferredTs = g.edges.find(
                (e) => e.target === cleanupNode.id && byId.get(e.source)?.name === "bootServer" && e.relation === "calls",
            );
            assert.ok(inferredTs, "bootServer -> shouldRunCleanup edge resolved");
            assert.equal(inferredTs.confidence, "inferred");

            // Generic .get() must NOT resolve to AuthConfig.get
            const getNode = g.nodes.find((n) => n.path === "src/authConfig.ts" && (n.name === "AuthConfig.get" || n.name === "get"));
            assert.ok(getNode);
            assert.equal(
                g.edges.some((e) => e.target === getNode.id && byId.get(e.source)?.name === "bootServer"),
                false,
                "generic .get() must not infer cross-file edge",
            );

            // 2. Luau untyped session.store:reconcileSnapshot() -> SnapshotStore.reconcileSnapshot (inferred), while :Destroy() is blocked
            const luauSnap = g.nodes.find((n) => n.path === "src/SnapshotStore.luau" && n.name.endsWith("reconcileSnapshot"));
            const luauDestroy = g.nodes.find((n) => n.path === "src/SnapshotStore.luau" && n.name.endsWith("Destroy"));
            assert.ok(luauSnap && luauDestroy);
            const inferredLuau = g.edges.find((e) => e.target === luauSnap.id && e.relation === "calls");
            assert.ok(inferredLuau, "Luau untyped :reconcileSnapshot() resolved via Tier B");
            assert.equal(inferredLuau.confidence, "inferred");
            assert.equal(
                g.edges.some((e) => e.target === luauDestroy.id && e.relation === "calls"),
                false,
                "generic Roblox :Destroy() must not infer cross-file edge",
            );

            // 3. Ambiguous BusA/BusB.dispatchAuditPayload: no guessed graph edge from forwardUntyped,
            //    and `plexer callers` surfaces forwardUntyped in unlinked footer while excluding typed runTypedBusB!
            const busANode = g.nodes.find((n) => n.path === "src/busA.ts" && n.name.includes("dispatchAuditPayload"));
            assert.ok(busANode);
            assert.equal(
                g.edges.some((e) => e.target === busANode.id && byId.get(e.source)?.name === "forwardUntyped"),
                false,
                "ambiguous untyped receiver should not guess an edge",
            );

            const callersTxt = execFileSync(process.execPath, [cliPath, "callers", "src/busA.ts:BusA.dispatchAuditPayload"], {
                cwd: tmp,
                encoding: "utf8",
            });
            assert.ok(callersTxt.includes("unlinked .dispatchAuditPayload() call sites"), "renders unlinked lexical call sites footer");
            assert.ok(callersTxt.includes("src/untypedDispatcher.ts"), "includes untypedDispatcher.ts site");
            assert.ok(!callersTxt.includes("runTypedBusB"), "excludes caller already linked to BusB.dispatchAuditPayload");

            const callersJson = JSON.parse(
                execFileSync(process.execPath, [cliPath, "callers", "src/busA.ts:BusA.dispatchAuditPayload", "--json"], {
                    cwd: tmp,
                    encoding: "utf8",
                }),
            );
            assert.equal(callersJson.matches[0].unlinkedCallSites?.length, 1);
            assert.equal(callersJson.matches[0].unlinkedCallSites[0].path, "src/untypedDispatcher.ts");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("suppresses Turn-0 hook output on pure conversational prompts and emits coEditPointers on edit prompts", async () => {
        const { queryPromptContext } = await import("../../src/claude/hooks.js");
        const { relevantRetrieval } = await import("../../src/hooks/format.js");
        const { agySessionPath } = await import("../../src/hooks/session.js");

        // 1. Pure conversational / non-code prompt on an indexed temp repo must emit 0 Turn-0 bytes
        const tmp = mkdtempSync(join(tmpdir(), "plexer-coedit-"));
        const selfMetaSid = `self-meta-${Date.now()}`;
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            mkdirSync(join(tmp, "test"), { recursive: true });
            writeFileSync(
                join(tmp, "src", "quotaValidator.ts"),
                [
                    "export function validateQuotaWindow(limit: number, used: number): boolean {",
                    "    return used < limit;",
                    "}",
                    "export function normalizeQuotaBucket(limit: number): number {",
                    "    return Math.max(0, limit);",
                    "}",
                    "export function formatQuotaError(limit: number): string {",
                    "    return `quota exceeded: ${limit}`;",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(tmp, "src", "quotaPolicy.ts"),
                [
                    "export function defaultQuotaLimit(tier: string): number {",
                    "    return tier === 'pro' ? 1000 : 100;",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(tmp, "src", "quotaMetrics.ts"),
                [
                    "export function recordQuotaDecision(allowed: boolean): number {",
                    "    return allowed ? 1 : 0;",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(tmp, "src", "billingRouter.ts"),
                [
                    'import { validateQuotaWindow } from "./quotaValidator";',
                    "export function routeBillingCheck(n: number, used: number): boolean {",
                    "    return validateQuotaWindow(n, used);",
                    "}",
                    "",
                ].join("\n"),
            );
            writeFileSync(
                join(tmp, "test", "quotaValidator.test.ts"),
                [
                    "// stem companion test",
                    "export function testSuite() {",
                    "    return true;",
                    "}",
                    "",
                ].join("\n"),
            );

            await buildGraph(tmp);
            const convOut = execFileSync(process.execPath, [cliPath, "_hook", "prompt"], {
                input: JSON.stringify({ session_id: selfMetaSid, cwd: tmp, prompt: "thanks, looks great!" }),
                encoding: "utf8",
            });
            assert.equal(convOut.trim(), "", "pure conversational prompt must emit 0 Turn-0 hook bytes");
            const editPrompt =
                "Update `validateQuotaWindow`, `normalizeQuotaBucket`, and `defaultQuotaLimit` so zero or negative quota limits return false immediately.";
            const askObj = queryPromptContext(tmp, editPrompt);
            assert.ok(askObj, "edit prompt produces retrieval result");
            assert.ok(Array.isArray(askObj.coEditPointers) && askObj.coEditPointers.length > 0, "populates coEditPointers");
            const formatted = relevantRetrieval(askObj, {}) || "";
            assert.ok(formatted.includes("likely co-edits / tests:"), "renders likely co-edits / tests header");
            assert.ok(formatted.includes("src/billingRouter.ts"), "points to 1-hop caller file");
            assert.ok(formatted.includes("test/quotaValidator.test.ts"), "points to covering test file");
            assert.ok(
                Buffer.byteLength(formatted, "utf8") <= 3400,
                `edit Turn-0 context must stay <= 3400B, got ${Buffer.byteLength(formatted, "utf8")}B`,
            );
        } finally {
            rmSync(agySessionPath(selfMetaSid), { force: true });
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});



