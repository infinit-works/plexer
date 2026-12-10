import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGraph, runHealthScan } from "../src/index.js";
import { exportViz } from "../src/viz/export.js";
import { createTempTracker, initGitCommit, runPlexerCli as runCli } from "./helpers/git-fixture.js";

const VIEWER_DIR = fileURLToPath(new URL("../src/viewer/", import.meta.url));
const { makeTempDir, cleanup } = createTempTracker("plexer-blast-viz-");

after(cleanup);

describe("Blast Pre-Image Deletion/Rename & Static ExportViz Treemap Sandbox", () => {
    it("resolves callers of pre-image deleted/renamed symbol and deleted barrel file on `plexer blast` post-refresh", async () => {
        const repo = makeTempDir("plexer-blast-preimg-");
        mkdirSync(join(repo, "src"), { recursive: true });
        mkdirSync(join(repo, "test"), { recursive: true });

        writeFileSync(
            join(repo, "src", "tax.ts"),
            [
                "export function computeLegacyTax(cents: number): number {",
                "    return Math.round(cents * 0.08);",
                "}",
                "export function keepStableFee(cents: number): number {",
                "    return cents + 50;",
                "}",
            ].join("\n") + "\n",
            "utf8",
        );
        writeFileSync(
            join(repo, "src", "barrel.ts"),
            'export { computeLegacyTax, keepStableFee } from "./tax";\n',
            "utf8",
        );
        writeFileSync(
            join(repo, "src", "checkout.ts"),
            [
                'import { computeLegacyTax } from "./barrel";',
                "export function finalizeCheckout(subtotal: number): number {",
                "    return subtotal + computeLegacyTax(subtotal);",
                "}",
            ].join("\n") + "\n",
            "utf8",
        );
        writeFileSync(
            join(repo, "test", "checkout.test.ts"),
            [
                'import { finalizeCheckout } from "../src/checkout";',
                "finalizeCheckout(1000);",
            ].join("\n") + "\n",
            "utf8",
        );
        initGitCommit(repo, "initial baseline");
        await buildGraph(repo, { force: true });

        // Mutate working tree: delete barrel.ts and rename computeLegacyTax -> computeModernTax
        rmSync(join(repo, "src", "barrel.ts"), { force: true });
        writeFileSync(
            join(repo, "src", "tax.ts"),
            [
                "export function computeModernTax(cents: number): number {",
                "    return Math.round(cents * 0.08);",
                "}",
                "export function keepStableFee(cents: number): number {",
                "    return cents + 50;",
                "}",
            ].join("\n") + "\n",
            "utf8",
        );

        // Run `plexer blast` WITHOUT `--no-refresh`: graph refreshes on working tree,
        // yet pre-image seeding must still trace deleted barrel + renamed symbol callers!
        const blastRes = runCli(repo, ["blast", "--json"]);
        assert.equal(blastRes.status, 0, blastRes.stderr);
        const report = JSON.parse(blastRes.stdout);
        const affectedPaths = new Set([
            ...(report.impacted || []).map((i) => i.path),
            ...(report.modules || []).flatMap((m) => (m.symbols || []).map((s) => s.path)),
            ...(report.testModules || []).flatMap((m) => (m.symbols || []).map((s) => s.path)),
        ]);
        assert.ok(affectedPaths.has("src/checkout.ts"), `expected pre-image caller src/checkout.ts, got ${[...affectedPaths]}`);
        assert.ok(affectedPaths.has("test/checkout.test.ts"), `expected pre-image test caller test/checkout.test.ts, got ${[...affectedPaths]}`);

        // `--export-viz` writes standalone interactive HTML for the PR blast radius
        const exportOut = makeTempDir("plexer-blast-export-");
        const vizBlast = runCli(repo, ["blast", "--export-viz", exportOut, "--title", "PR Tax Migration"]);
        assert.equal(vizBlast.status, 0, vizBlast.stderr);
        const htmlPath = join(exportOut, "index.html");
        assert.equal(existsSync(htmlPath), true, "plexer blast --export-viz must create index.html");
        const exportedHtml = readFileSync(htmlPath, "utf8");
        assert.ok(exportedHtml.includes("window.__PLEXER_DATA__"), "exported page must embed __PLEXER_DATA__");
        assert.ok(exportedHtml.includes("PR Tax Migration"), "exported page must include subtitle");
    });

    it("embeds compact treemapData JSON and native in-app treemap renderer in static exportViz without iframe or external ESM fetches", async () => {
        const repo = makeTempDir("plexer-export-treemap-");
        mkdirSync(join(repo, "src"), { recursive: true });
        writeFileSync(
            join(repo, "src", "worker.ts"),
            [
                "export function dispatchTask(id: string): string {",
                "    return id.trim();",
                "}",
            ].join("\n") + "\n",
            "utf8",
        );
        initGitCommit(repo, "init");
        await buildGraph(repo, { force: true });
        await runHealthScan(repo, { save: true });

        const outDir = makeTempDir("plexer-viz-out-");
        const res = exportViz({
            contextDir: join(repo, "plexer"),
            viewerDir: VIEWER_DIR,
            outDir,
            repoName: "treemap-demo",
            tabs: ["context", "code", "treemap"],
        });
        const page = readFileSync(res.file, "utf8");

        // Verify native in-app treemap container (zero iframe rebuilds) and zero external <script type="module" src="..."> fetches
        assert.ok(page.includes('id="treemap-root"'), "exported HTML must include native #treemap-root container");
        assert.equal(/<iframe[^>]*id="treemap-frame"/i.test(page), false, "exported HTML must not use legacy treemap iframe");
        assert.equal(/<script[^>]+type="module"[^>]+src=/i.test(page), false, "exported HTML must inline all ESM modules without external src fetches");

        // Verify Files tab + quiet HUD edge popover controls are present in exported HTML
        assert.ok(page.includes('id="tab-files"'), "exported HTML must expose #tab-files tab");
        assert.equal(page.includes('id="tab-modules"'), false, "exported HTML must not expose legacy #tab-modules tab");
        assert.ok(page.includes('id="hud-edges-toggle"'), "exported HTML must include compact Edges HUD toggle");
        assert.ok(page.includes('id="hud-broken-slot"'), "exported HTML must include inline Broken chip slot");

        // Verify __PLEXER_DATA__ embeds compact treemapData JSON + native squarify renderer + safe HTML escaping
        assert.ok(page.includes("treemapData:"), "__PLEXER_DATA__ must embed treemapData");
        assert.ok(page.includes("function squarifyTreemap"), "exported HTML must inline native squarifyTreemap renderer");
        assert.ok(
            page.includes("escapeHtml(iss.summary)") || (page.includes("iss.message || iss.summary") && page.includes("escapeHtml(msg)")),
            "native treemap tooltip must escape issue text safely",
        );
        assert.ok(page.includes("src/worker.ts"), "embedded treemapData must include indexed file nodes");
    });
});
