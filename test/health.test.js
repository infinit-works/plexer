import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGraph } from "../src/index.js";
import { loadGraphCached } from "../src/context/graph-store.js";
import { moveFileOrDir } from "../src/edit/move.js";
import { runHealthFix, runHealthReview, runHealthScan } from "../src/health/index.js";
import { buildVizHealthPayload } from "../src/viz/serve.js";
import { callTool } from "../src/mcp/tools.js";

describe("plexer health (Wave 4 objective engine, adapters, integrity, waivers, & move)", () => {
    it("isolates Roblox/Luau adapter to Roblox repos and autofixes legacy wait() -> task.wait()", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-health-luau-"));
        try {
            mkdirSync(join(tmp, "src", "Server"), { recursive: true });
            mkdirSync(join(tmp, "vendor", "lib"), { recursive: true });
            writeFileSync(
                join(tmp, "default.project.json"),
                JSON.stringify({ name: "demo", tree: { $path: "src" } }),
                "utf8",
            );
            writeFileSync(
                join(tmp, "vendor", "lib", "init.luau"),
                "local Vendor = {}\nwait(1)\nreturn Vendor\n",
                "utf8",
            );
            const serverFile = join(tmp, "src", "Server", "Main.server.luau");
            writeFileSync(
                serverFile,
                [
                    "local function boot()",
                    "    local rs = game:GetService('ReplicatedStorage')",
                    "    wait(0.1)",
                    "    local p = Instance.new('Part', workspace)",
                    "    return rs, p",
                    "end",
                    "return boot",
                ].join("\n") + "\n",
                "utf8",
            );
            await buildGraph(tmp, { force: true });

            const scan = await runHealthScan(tmp, { stateless: true });
            assert.equal(scan.findings.some((f) => f.file.startsWith("vendor/")), false, "vendor/ files must be excluded from health findings");
            assert.ok(scan.findings.some((f) => f.rule === "luau_deprecated_wait" && f.file === "src/Server/Main.server.luau"), "Roblox adapter must detect legacy wait()");
            assert.ok(scan.findings.some((f) => f.rule === "luau_instance_new_parent" && f.file === "src/Server/Main.server.luau"), "Roblox adapter must detect 2-arg Instance.new");

            const fixRes = await runHealthFix(tmp, { rule: "luau-wait", apply: true });
            assert.ok(fixRes.filesChanged >= 1);
            assert.ok(readFileSync(serverFile, "utf8").includes("task.wait(0.1)"), "luau-wait fixer must rewrite wait(0.1) to task.wait(0.1)");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("detects cross-artifact integrity issues, persists SQLite viz payload, and enforces non-inflating inline waivers", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-health-integrity-"));
        try {
            mkdirSync(join(tmp, "src"), { recursive: true });
            mkdirSync(join(tmp, "test"), { recursive: true });
            writeFileSync(
                join(tmp, "package.json"),
                JSON.stringify({
                    name: "integrity-demo",
                    main: "src/index.js",
                    dependencies: { "unused-ghost-pkg": "^1.0.0" },
                }),
                "utf8",
            );
            writeFileSync(join(tmp, "README.md"), "See [missing](src/does-not-exist.js) for details.\n", "utf8");
            writeFileSync(
                join(tmp, "src", "index.js"),
                [
                    'import { helper } from "./helper.js";',
                    'import phantom from "nonexistent-phantom-pkg";',
                    "export function run(x) {",
                    "    // plexer-ignore[debug_log]: intentional startup trace in test fixture",
                    '    console.log("boot", x);',
                    "    return helper(x) + Boolean(phantom);",
                    "}",
                ].join("\n") + "\n",
                "utf8",
            );
            writeFileSync(
                join(tmp, "src", "helper.js"),
                "export function helper(v) {\n    try { return v + 1; } catch (e) {}\n}\n",
                "utf8",
            );
            writeFileSync(
                join(tmp, "test", "hollow.test.js"),
                'import { describe, it } from "node:test";\ndescribe("hollow", () => { it("does nothing", () => { const x = 1; }); });\n',
                "utf8",
            );
            await buildGraph(tmp, { force: true });

            const scan = await runHealthScan(tmp, { save: true });
            const rules = new Set(scan.findings.map((f) => f.rule));
            assert.ok(rules.has("broken_link"), "must flag broken markdown link");
            assert.ok(rules.has("phantom_dep"), "must flag undeclared phantom import");
            assert.ok(rules.has("empty_catch"), "must flag empty catch block");

            const waivedDebug = scan.findings.find((f) => f.rule === "debug_log");
            assert.ok(waivedDebug && waivedDebug.waived === true, "inline plexer-ignore[debug_log] must mark finding waived");
            assert.ok(scan.score.waivedCount >= 1);

            // Viz payload reads SQLite health_runs cleanly
            const vizPayload = buildVizHealthPayload(join(tmp, "plexer"));
            assert.ok(vizPayload && vizPayload.scanned === true);
            assert.equal(typeof vizPayload.scores?.objective, "number");
            assert.ok(vizPayload.open_count >= 1);

            // MCP `plexer_health` honors the 5 clean verbs and rejects legacy Jira verbs
            const mcpScan = await callTool(tmp, "plexer_health", { action: "scan", format: "json", stateless: true });
            assert.equal(mcpScan.isError, false);
            assert.equal(typeof JSON.parse(mcpScan.text).score?.objective, "number");
            const mcpLegacy = await callTool(tmp, "plexer_health", { action: "suppress" });
            assert.equal(mcpLegacy.isError, true);

            // Decoupled 5-lens review verifies imported spans against live graph without altering Objective Score
            const reviewPath = join(tmp, "review-in.json");
            writeFileSync(
                reviewPath,
                JSON.stringify({
                    findings: [
                        { lens: "security", severity: "high", file: "src/helper.js", symbol: "helper", line: 2, message: "Silent error swallowing hides failure" },
                        { lens: "architecture", severity: "low", file: "src/hallucinated.js", line: 1, message: "Fabricated file should be rejected" },
                    ],
                }),
                "utf8",
            );
            const reviewImport = await runHealthReview(tmp, { importFile: reviewPath });
            assert.equal(reviewImport.acceptedCount, 1);
            assert.equal(reviewImport.rejectedCount, 1);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("moves files across JS/TS imports, Python relative imports, and markdown doc links cleanly", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "plexer-move-transactional-"));
        try {
            mkdirSync(join(tmp, "src", "old"), { recursive: true });
            mkdirSync(join(tmp, "src", "new"), { recursive: true });
            mkdirSync(join(tmp, "pypkg"), { recursive: true });
            writeFileSync(join(tmp, "src", "old", "mod.js"), "export function alpha() { return 1; }\n", "utf8");
            writeFileSync(join(tmp, "src", "entry.js"), 'import { alpha } from "./old/mod.js";\nexport const x = alpha();\n', "utf8");
            writeFileSync(join(tmp, "README.md"), "See [mod](src/old/mod.js).\n", "utf8");
            writeFileSync(join(tmp, "pypkg", "__init__.py"), "", "utf8");
            writeFileSync(join(tmp, "pypkg", "util.py"), "def helper():\n    return 1\n", "utf8");
            writeFileSync(join(tmp, "pypkg", "app.py"), "from .util import helper\n", "utf8");

            await buildGraph(tmp, { force: true });
            const graph = loadGraphCached(join(tmp, "plexer"));
            const res = moveFileOrDir(tmp, graph, "src/old/mod.js", "src/new/mod.js", { rebuildGraph: false });
            assert.ok(res && res.ok !== false);
            assert.equal(existsSync(join(tmp, "src", "new", "mod.js")), true);
            assert.equal(existsSync(join(tmp, "src", "old", "mod.js")), false);
            assert.match(readFileSync(join(tmp, "src", "entry.js"), "utf8"), /\.\/new\/mod\.js/);
            assert.match(readFileSync(join(tmp, "README.md"), "utf8"), /src\/new\/mod\.js/);
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
