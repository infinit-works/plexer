import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";
import { buildGraph, exportViz, runHealthScan, startVizServer } from "../src/index.js";
import * as vizServe from "../src/viz/serve.js";
import { stripModuleDirectives } from "../src/viz/export.js";
import { createSidecarHandlers } from "../sidecars/viz/main.mjs";
import { CODE_MODE_TOOLS, callTool } from "../src/mcp/tools.js";
import { codeModeMcpInstructions } from "../src/mcp/instructions.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const CLEANUP_DIRS = [];

function makeTempDir(prefix) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    CLEANUP_DIRS.push(dir);
    return dir;
}

after(() => {
    for (const d of CLEANUP_DIRS) {
        rmSync(d, { recursive: true, force: true });
    }
});

describe("Decisions Q1, Q2, Q3, Q4, Q21b — Semver, Default viewerDir, MCP Edit Parity, Treemap API Cleanup & Safe ESM Bundling", () => {
    it("Q1: keeps package.json and plugin.json versions in sync and src/index.d.ts viz types aligned", () => {
        const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
        const plugin = JSON.parse(readFileSync(join(REPO_ROOT, "plugin.json"), "utf8"));
        assert.match(pkg.version, /^\d+\.\d+\.\d+(?:[-+][^\s]+)?$/, "package.json version must be valid semver");
        assert.equal(plugin.version, pkg.version, "plugin.json version must stay synced with package.json");
        assert.deepEqual(pkg.release?.versions, ["plugin.json"], "release automation must keep plugin.json synced");

        const dts = readFileSync(join(REPO_ROOT, "src", "index.d.ts"), "utf8");
        assert.match(dts, /export interface VizServerOptions \{[\s\S]*?viewerDir\?: string;/);
        assert.match(dts, /export interface ExportVizOptions \{[\s\S]*?viewerDir\?: string;/);
        assert.match(dts, /export interface ExportVizResult \{[\s\S]*?hasTreemap: boolean;/);
    });

    it("Q2 + Q4: startVizServer works without viewerDir, serves /api/treemap-data, and returns 404 on removed /api/treemap", async () => {
        assert.equal("renderHealthTreemapHtml" in vizServe, false, "renderHealthTreemapHtml must be removed from serve.js");
        assert.equal("getCachedTreemapPayload" in vizServe, false, "getCachedTreemapPayload must be removed from serve.js");

        const repo = makeTempDir("plexer-dec-viz-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(
            join(repo, "src", "calc.js"),
            "export function doubleValue(n) {\n    return n * 2;\n}\n",
            "utf8",
        );
        await buildGraph(repo, { force: true });
        await runHealthScan(repo, { save: true });

        // Q2: startVizServer without viewerDir defaults to bundled src/viewer/
        const srv = await startVizServer({
            root: repo,
            contextDir: join(repo, "plexer"),
            port: 0,
        });
        try {
            const indexRes = await fetch(`${srv.url}/`);
            assert.equal(indexRes.status, 200, "GET / must serve bundled viewer index.html without explicit viewerDir");
            const indexHtml = await indexRes.text();
            assert.ok(indexHtml.includes('id="treemap-root"'), "index.html must be the bundled viewer HTML");

            const appJsRes = await fetch(`${srv.url}/app.js`);
            assert.equal(appJsRes.status, 200, "GET /app.js must serve bundled viewer module");

            // Q4: /api/treemap-data works with ETag/304, while legacy /api/treemap returns 404
            const tmData = await fetch(`${srv.url}/api/treemap-data`);
            assert.equal(tmData.status, 200, "/api/treemap-data must return 200");
            const etag = tmData.headers.get("etag");
            assert.ok(etag, "/api/treemap-data must emit ETag");
            const body = await tmData.json();
            assert.ok(body?.tree && body.tree.file_count >= 1, "/api/treemap-data must return treemap tree payload");

            const tm304 = await fetch(`${srv.url}/api/treemap-data`, { headers: { "If-None-Match": etag } });
            assert.equal(tm304.status, 304, "/api/treemap-data must return 304 on matching ETag");

            const legacyHtml = await fetch(`${srv.url}/api/treemap`);
            assert.equal(legacyHtml.status, 404, "GET /api/treemap must return 404");

            const legacyJson = await fetch(`${srv.url}/api/treemap?format=json`);
            assert.equal(legacyJson.status, 404, "GET /api/treemap?format=json must return 404");
        } finally {
            await srv.close();
        }

        // Sidecar also removes /api/treemap while keeping /api/treemap-data
        const sidecar = createSidecarHandlers({ allowedRoots: [repo], strictWs: true });
        assert.equal(sidecar.apis["/api/treemap"], undefined, "sidecar must not expose /api/treemap");
        const sidecarTm = sidecar.apis["/api/treemap-data"]({ ws: repo });
        assert.equal(sidecarTm.status, 200, "sidecar /api/treemap-data must return 200");
    });

    it("Q2 + Q21b: exportViz works without viewerDir and produces a vm.Script-valid inline bundle without corrupting literals/regexes", async () => {
        const repo = makeTempDir("plexer-dec-export-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(
            join(repo, "src", "service.js"),
            "export function pingService() {\n    return 'pong';\n}\n",
            "utf8",
        );
        await buildGraph(repo, { force: true });
        await runHealthScan(repo, { save: true });

        const outDir = makeTempDir("plexer-dec-export-out-");
        // Omit viewerDir to test Q2 default resolution
        const res = exportViz({
            contextDir: join(repo, "plexer"),
            outDir,
            repoName: "decisions-export",
        });
        assert.equal(existsSync(res.file), true, "exportViz must write index.html without explicit viewerDir");
        assert.equal(res.hasTreemap, true);

        const html = readFileSync(res.file, "utf8");
        const scriptMatch = html.match(/<script type="module">\r?\n([\s\S]*?)\r?\n<\/script>/);
        assert.ok(scriptMatch, "exported HTML must contain inline <script type=\"module\"> bundle");
        const scriptBody = scriptMatch[1].replace(/<\\\/script/gi, "</script");
        assert.doesNotThrow(
            () => new vm.Script(scriptBody, { filename: "exported-viewer-bundle.js" }),
            "extracted inline <script> bundle must parse cleanly via vm.Script with zero syntax or identifier-collision errors",
        );

        // Lexical stripModuleDirectives edge cases: multiline imports/exports, export default, literals, regexes, comments
        const synthetic = [
            'import {',
            '  alpha,',
            '  beta as localBeta,',
            '} from "./state.js";',
            'import defaultOnly, { gamma } from "./other.js";',
            'import "./side-effect.js";',
            'export * from "./reexp.js";',
            'export {',
            '  alpha,',
            '  gamma',
            '};',
            'export { delta } from "./delta.js";',
            'export const strGuard = "import { x } from \\"./fake.js\\";\\nexport const y = 1;";',
            'export const tplGuard = `',
            'import { fake } from "./nope.js";',
            '${`nested ${"export default 99"}`}',
            'export function fakeFn() {}',
            '`;',
            'export const reGuard = /import \\{ a \\} from "\\.\\/re\\.js"|export default /g;',
            '/* multiline comment',
            'import { inComment } from "./comment.js";',
            'export const commentVal = 1;',
            '*/',
            'export function checkMeta(obj) {',
            '  return obj.export + obj.import;',
            '}',
            'export default function namedDefault() { return 42; }',
            'const anonHolder = (() => 1)();',
            'export default { ok: true, count: anonHolder };',
        ].join("\n");

        const stripped = stripModuleDirectives(synthetic, 0);
        assert.doesNotThrow(
            () => new vm.Script(stripped, { filename: "synthetic-strip.js" }),
            "stripped synthetic module must compile cleanly via vm.Script",
        );
        const ctx = vm.createContext({});
        const evalRes = vm.runInContext(
            `${stripped}\n({ strGuard, tplGuard, reGuard, checkMeta, namedDefault });`,
            ctx,
        );
        assert.equal(evalRes.strGuard, 'import { x } from "./fake.js";\nexport const y = 1;');
        assert.ok(evalRes.tplGuard.includes('import { fake } from "./nope.js";'));
        assert.ok(evalRes.tplGuard.includes("export default 99"));
        assert.ok(evalRes.tplGuard.includes("export function fakeFn() {}"));
        assert.equal(Object.prototype.toString.call(evalRes.reGuard), "[object RegExp]");
        assert.equal(evalRes.reGuard.test('import { a } from "./re.js"'), true);
        assert.equal(evalRes.checkMeta({ export: 10, import: 5 }), 15);
        assert.equal(evalRes.namedDefault(), 42);
    });

    it("Q3: MCP plexer_edit supports action: 'move' (dry-run, apply, root confinement) and patch insert_before / insert_after", async () => {
        const editSchema = CODE_MODE_TOOLS.find((t) => t.name === "plexer_edit");
        assert.ok(editSchema, "CODE_MODE_TOOLS must include plexer_edit");
        assert.deepEqual(editSchema.inputSchema.properties.action.enum, ["patch", "rename", "move"]);
        for (const prop of ["from", "to", "insert_before", "insert_after", "mode"]) {
            assert.ok(prop in editSchema.inputSchema.properties, `plexer_edit schema must declare "${prop}"`);
        }
        assert.ok(codeModeMcpInstructions().includes("patch | rename | move"));

        const repo = makeTempDir("plexer-dec-mcp-edit-");
        mkdirSync(join(repo, "src", "old"), { recursive: true });
        writeFileSync(
            join(repo, "src", "old", "math.js"),
            [
                "export function add(a, b) {",
                "    return a + b;",
                "}",
            ].join("\n") + "\n",
            "utf8",
        );
        writeFileSync(
            join(repo, "src", "consumer.js"),
            [
                'import { add } from "./old/math.js";',
                "",
                "export function runSum() {",
                "    return add(2, 3);",
                "}",
            ].join("\n") + "\n",
            "utf8",
        );
        await buildGraph(repo, { force: true });

        // 1. patch insert_before & insert_after
        const insBefore = await callTool(repo, "plexer_edit", {
            action: "patch",
            target: "src/old/math.js:add",
            body: "export function beforeAdd() { return 0; }",
            insert_before: true,
        });
        assert.equal(insBefore.isError, false, `insert_before failed: ${insBefore.text}`);
        const afterBeforeText = readFileSync(join(repo, "src", "old", "math.js"), "utf8");
        assert.ok(
            afterBeforeText.indexOf("function beforeAdd") < afterBeforeText.indexOf("function add"),
            "insert_before must insert code before target symbol while keeping target intact",
        );

        const insAfter = await callTool(repo, "plexer_edit", {
            action: "patch",
            target: "src/old/math.js:add",
            body: "export function afterAdd() { return 1; }",
            insert_after: true,
        });
        assert.equal(insAfter.isError, false, `insert_after failed: ${insAfter.text}`);
        const afterBothText = readFileSync(join(repo, "src", "old", "math.js"), "utf8");
        assert.ok(
            afterBothText.indexOf("function add") < afterBothText.indexOf("function afterAdd"),
            "insert_after must insert code after target symbol while keeping target intact",
        );

        // Conflicting flags rejected
        const conflict = await callTool(repo, "plexer_edit", {
            action: "patch",
            target: "src/old/math.js:add",
            body: "const x = 1;",
            insert_before: true,
            insert_after: true,
        });
        assert.equal(conflict.isError, true, "combining insert_before and insert_after must fail");

        // 2. move dry-run (must not modify files on disk)
        const moveDry = await callTool(repo, "plexer_edit", {
            action: "move",
            from: "src/old/math.js",
            to: "src/lib/math.js",
            dry_run: true,
        });
        assert.equal(moveDry.isError, false, `move dry-run failed: ${moveDry.text}`);
        assert.match(moveDry.text, /\[dry-run\] moved src\/old\/math\.js -> src\/lib\/math\.js/);
        assert.ok(moveDry.text.includes("src/consumer.js"), "dry-run must report rewritten importer");
        assert.equal(existsSync(join(repo, "src", "old", "math.js")), true, "dry-run must not move source file");
        assert.equal(existsSync(join(repo, "src", "lib", "math.js")), false, "dry-run must not create destination file");

        // 3. move repo root confinement guard
        const moveEscape = await callTool(repo, "plexer_edit", {
            action: "move",
            from: "src/old/math.js",
            to: "../escaped.js",
        });
        assert.equal(moveEscape.isError, true, "move outside repo root must be rejected");

        // 4. move apply (moves file, rewrites importer, refreshes graph)
        const moveApply = await callTool(repo, "plexer_edit", {
            action: "move",
            from: "src/old/math.js",
            to: "src/lib/math.js",
            dryRun: false,
        });
        assert.equal(moveApply.isError, false, `move apply failed: ${moveApply.text}`);
        assert.match(moveApply.text, /^moved src\/old\/math\.js -> src\/lib\/math\.js/);
        assert.equal(existsSync(join(repo, "src", "old", "math.js")), false, "old file must be moved");
        assert.equal(existsSync(join(repo, "src", "lib", "math.js")), true, "destination file must exist");

        const rewrittenConsumer = readFileSync(join(repo, "src", "consumer.js"), "utf8");
        assert.ok(
            rewrittenConsumer.includes('from "./lib/math.js"'),
            `consumer import must be rewritten to ./lib/math.js, got:\n${rewrittenConsumer}`,
        );

        // Graph must reflect the moved file immediately
        const readMoved = await callTool(repo, "plexer_read", { spans: "src/lib/math.js:add" });
        assert.equal(readMoved.isError, false, `graph must index moved symbol: ${readMoved.text}`);
        assert.ok(readMoved.text.includes("return a + b;"));
    });
});
