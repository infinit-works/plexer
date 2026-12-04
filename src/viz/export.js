/**
 * `plexer viz --export <dir>`: the interactive canvas viewer as one self-contained HTML file.
 *
 * Inlines CSS, zero-dependency ESM modules, and graph data into a single `index.html`
 * that can be opened directly via `file://`, published to GitHub Pages, or attached to a CI build.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadGraphCached } from "../context/graph-store.js";
import { augmentGraphWithRepoFiles, buildVizHealthPayload, encodeCompactCodeGraph, renderHealthTreemapData } from "./serve.js";

/**
 * JSON safe to drop inside a `<script>` element.
 */
function inlineJson(value) {
    return JSON.stringify(value ?? null)
        .replace(/</g, "\\u003c")
        .replace(/>/g, "\\u003e")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
}

/** Topological order of native zero-dep ESM modules under `src/viewer/`. */
export const VIEWER_ESM_ORDER = [
    "state.js",
    "transport.js",
    "spatial.js",
    "lod.js",
    "gl-renderer.js",
    "renderer.js",
    "outline.js",
    "inspector.js",
    "treemap.js",
    "sidecar.js",
    "app.js",
];

function stripModuleDirectives(src) {
    return src
        .replace(/^[ \t]*import\s+(?:[^;"'\n]*?\s+from\s+)?["']\.\/[^"']+["'];?[ \t]*$/gm, "")
        .replace(/^[ \t]*import\s*\{[\s\S]*?\}\s*from\s*["']\.\/[^"']+["'];?[ \t]*$/gm, "")
        .replace(/^[ \t]*export\s+\*\s+from\s+["']\.\/[^"']+["'];?[ \t]*$/gm, "")
        .replace(/^[ \t]*export\s+\{[^}]*\};?[ \t]*$/gm, "")
        .replace(/^[ \t]*export\s+default\s+/gm, "")
        .replace(/^[ \t]*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "");
}

function buildInlineViewerBundle(viewerDir) {
    const parts = [];
    for (const file of VIEWER_ESM_ORDER) {
        const full = join(viewerDir, file);
        if (!existsSync(full)) continue;
        const raw = readFileSync(full, "utf8");
        parts.push(`// --- ${file} ---\n${stripModuleDirectives(raw)}`);
    }
    return { bundleJs: parts.join("\n\n") };
}

/** The two tags this exporter rewrites, verbatim from viewer/index.html. */
const LINK_TAG = '<link rel="stylesheet" href="/style.css">';
const SCRIPT_TAG = '<script type="module" src="/app.js"></script>';

export function exportViz(opts) {
    const html = readFileSync(join(opts.viewerDir, "index.html"), "utf8");
    if (!html.includes(LINK_TAG) || !html.includes(SCRIPT_TAG)) {
        throw new Error("viz export: viewer/index.html no longer matches the asset tags this exporter rewrites");
    }
    const css = readFileSync(join(opts.viewerDir, "style.css"), "utf8");
    const { bundleJs } = buildInlineViewerBundle(opts.viewerDir);
    const rawTabs = opts.tabs ?? ["context", "code", "outline"];
    const tabs = [...new Set(rawTabs.map((t) => (t === "modules" ? "files" : t)))];
    const wantContext = Boolean(opts.contextGraph) || tabs.includes("context");
    const context = opts.contextGraph ?? { nodes: [], edges: [], meta: {} };
    const wantedCode = tabs.includes("code") || tabs.includes("files") || tabs.includes("symbols") || tabs.includes("outline");
    const repoRoot = opts.rootDir ?? dirname(opts.contextDir);
    const loadedCode = wantedCode ? loadGraphCached(opts.contextDir) : null;
    const rawCode = loadedCode ? augmentGraphWithRepoFiles(loadedCode, repoRoot, opts.contextDir) : null;
    const codeNodes = rawCode?.nodes?.length ?? 0;
    const compactCode = rawCode ? encodeCompactCodeGraph(rawCode) : null;
    const health = buildVizHealthPayload(opts.contextDir);
    const wantTreemap = !opts.tabs || tabs.includes("treemap");
    const treemapData = wantTreemap ? renderHealthTreemapData(repoRoot, opts.contextDir) : null;
    const effectiveTabs = treemapData && !tabs.includes("treemap")
        ? [...tabs, "treemap"]
        : tabs.filter((t) => t !== "treemap" || Boolean(treemapData));
    let defaultTab = tabs.includes("files") && !tabs.includes("code") ? "files" : "code";
    if (wantContext && (opts.contextGraph || context.nodes.length > 0 || (codeNodes === 0 && !treemapData))) {
        defaultTab = "context";
    } else if (codeNodes === 0 && treemapData && effectiveTabs.includes("treemap")) {
        defaultTab = "treemap";
    }
    const contextGraph = {
        ...context,
        meta: { ...context.meta, repoName: opts.repoName, subtitle: opts.subtitle, defaultTab, tabs: effectiveTabs },
    };
    const data = [
        "<script>window.__PLEXER_DATA__ = {",
        `  health: ${inlineJson(health)},`,
        `  treemapData: ${inlineJson(treemapData)},`,
        `  contextGraph: ${inlineJson(contextGraph)},`,
        `  codeGraph: ${inlineJson(compactCode)}`,
        "};</script>",
    ].join("\n");
    const safeCss = css.replace(/<\/style/gi, "<\\/style");
    const safeJs = bundleJs.replace(/<\/script/gi, "<\\/script");
    const page = html
        .replace(LINK_TAG, () => `<style>\n${safeCss}\n</style>`)
        .replace(SCRIPT_TAG, () => `${data}\n<script type="module">\n${safeJs}\n</script>`);
    mkdirSync(opts.outDir, { recursive: true });
    const file = join(opts.outDir, "index.html");
    writeFileSync(file, page);
    return {
        file,
        bytes: Buffer.byteLength(page),
        contextNodes: contextGraph.nodes.length,
        codeNodes,
        hasTreemap: Boolean(treemapData),
        defaultTab,
        tabs: effectiveTabs,
    };
}
