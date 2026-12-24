/**
 * CLI wiring for `plexer blast`.
 */
import { basename, resolve } from "node:path";
import { loadGraphCached } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { readWorkspaceMeta } from "../context/workspace-path.js";
import { containerLangOf, warmContainerGrammars } from "../graph/container.js";
import { languageOf, warmDepthGrammars } from "../graph/extract.js";
import { genericLangOf, warmGenericGrammars } from "../graph/generic.js";
import { resolveCliChoice, resolveCliDepth } from "../graph/traverse-cli.js";
import { fuseLspReferencesForSymbol } from "../lsp/fuse.js";
import { blastRadiusIn, importSpecMatchesPath, regroupBlastReport } from "./blast.js";
import { changedFiles, git, refExists } from "./diff.js";
import { markdownReport, mermaidDiagram, textReport } from "./render.js";

const DEFAULT_DEPTH = 2;
const ALLOWED_FORMATS = ["text", "markdown", "mermaid", "json"];

async function warmBlastGrammars(diff, graph) {
    const depthWarm = new Set(), genericWarm = new Set(), containerWarm = new Set();
    const addLang = (rel) => {
        if (!rel) return;
        const c = containerLangOf(rel), d = languageOf(rel), g = genericLangOf(rel);
        if (c) containerWarm.add(c.name);
        else if (d) depthWarm.add(d);
        else if (g) genericWarm.add(g.name);
    };
    const targets = new Set(), delOrRen = [];
    for (const f of diff.files) {
        if (f.status === "added") continue;
        const rel = f.oldPath ?? f.path;
        addLang(rel);
        targets.add(f.path);
        if (f.oldPath) targets.add(f.oldPath);
        if (f.status === "deleted" || f.status === "renamed") delOrRen.push(rel);
    }
    if (graph._inEdges && delOrRen.length === 0) {
        const frontier = [...targets];
        for (let i = 0; i < frontier.length; i++) {
            for (const e of graph._inEdges.get(frontier[i]) ?? []) {
                if (e.relation !== "imports" && e.relation !== "reexports") continue;
                addLang(e.source);
                if (e.relation === "reexports" && !targets.has(e.source)) { targets.add(e.source); frontier.push(e.source); }
            }
        }
    } else {
        const edges = graph.edges ?? [];
        let grew = true;
        while (grew) {
            grew = false;
            for (const e of edges) {
                if (e.relation !== "imports" && e.relation !== "reexports") continue;
                if (!targets.has(e.target) && !delOrRen.some((p) => importSpecMatchesPath(e.source, e.target, p))) continue;
                addLang(e.source);
                if (e.relation === "reexports" && !targets.has(e.source)) { targets.add(e.source); grew = true; }
            }
        }
    }
    if (containerWarm.size) await warmContainerGrammars([...containerWarm]);
    if (depthWarm.size) await warmDepthGrammars([...depthWarm]);
    if (genericWarm.size) await warmGenericGrammars([...genericWarm]);
}

const MAX_BLAST_LSP_SEEDS = 4;

function applyLspHitsToBlastReport(report, lspHits, changedSet) {
    const byId = new Map((report.impacted || []).map((h) => [h.id, h]));
    let applied = false;
    for (const lh of lspHits) {
        const node = lh.node;
        if (!node?.id || !node.path || changedSet.has(node.path)) continue;
        const existing = byId.get(node.id);
        if (existing) {
            existing.lspVerified = true;
            existing.confidence = "exact";
            if (Array.isArray(lh.sites) && lh.sites.length > 0) {
                existing.sites = [...new Set([...(existing.sites || []), ...lh.sites])].sort((a, b) => a - b);
            }
            applied = true;
            continue;
        }
        const added = {
            id: node.id, name: node.name, kind: node.kind, path: node.path, span: node.span,
            relation: lh.via || "lsp_reference", via: lh.via || "lsp_reference", depth: 1,
            confidence: "exact", lspVerified: true,
            ...(Array.isArray(lh.sites) && lh.sites.length ? { sites: lh.sites, siteCount: lh.sites.length } : {}),
        };
        byId.set(added.id, added);
        report.impacted.push(added);
        applied = true;
    }
    return applied;
}

async function fuseLspIntoBlastReport(report, graph, root, opts) {
    if (opts?.lsp === false || (!opts?.lspPool && opts?.lsp !== true) || !report?.seeds?.length) return;
    const nonWhole = report.seeds.filter((s) => s?.path && !s.wholeFile);
    const candidateSeeds = (nonWhole.length ? nonWhole : report.seeds.filter((s) => s?.path)).slice(0, MAX_BLAST_LSP_SEEDS);
    if (!candidateSeeds.length) return;

    const sharedPool = opts.lspPool ?? null;
    let pool = sharedPool;
    if (!pool && opts.lsp === true) {
        const { createLspPool } = await import("../lsp/pool.js");
        pool = createLspPool({ maxServers: 2, idleMs: 60_000 });
    }
    if (!pool) return;

    const deadline = Date.now() + (opts.lsp ? 5000 : 400);
    const collectedHits = [];
    try {
        for (const seed of candidateSeeds) {
            const remaining = deadline - Date.now();
            if (remaining <= 20) break;
            const fused = await fuseLspReferencesForSymbol({
                lspPool: pool, repoRoot: root, graph, symbol: seed,
                forceWarm: Boolean(opts.lsp), timeoutMs: remaining,
            });
            if (fused?.used && fused.hits?.length) collectedHits.push(...fused.hits);
        }
    } finally {
        if (!sharedPool) await pool.shutdownAll();
    }

    if (!collectedHits.length) return;
    const changedSet = new Set((report.changed || []).map((c) => c.path));
    if (!applyLspHitsToBlastReport(report, collectedHits, changedSet)) return;
    regroupBlastReport(report, graph, { contractBreaks: report.contractBreaks ?? opts?.contractBreaks });
}

async function runWorkspaceBlastCommand(root, format, depth, opts) {
    const { listWorkspaceRepos } = await import("../workspace/workspace.js");
    const { repos, missing } = listWorkspaceRepos(root, opts.globalDir);
    if (repos.length === 0) {
        console.error(`✗ no built graphs found in workspace ${root} — run \`plexer build\` first`);
        process.exit(1);
    }
    const results = [];
    for (const { label, dir: childDir } of repos) {
        if (opts.base !== undefined && !refExists(childDir, opts.base)) continue;
        const diff = changedFiles(childDir, opts.base);
        if (!diff || diff.files.length === 0) continue;
        const childCtxDir = contextDirFor(childDir, opts.globalDir);
        const graph = loadGraphCached(childCtxDir);
        if (!graph) continue;
        await warmBlastGrammars(diff, graph);
        const report = blastRadiusIn(graph, childCtxDir, diff.files, diff.basis, depth, { rootDir: childDir, baseRef: diff.baseRef });
        await fuseLspIntoBlastReport(report, graph, childDir, opts);
        if (opts.owners !== false) {
            const { attachOwners, diffAuthors, localIdentity } = await import("./owners.js");
            const authors = opts.base === undefined ? localIdentity(childDir) : diffAuthors(childDir, opts.base);
            attachOwners(childDir, report, { contextDir: childCtxDir, headSha: report._headSha ?? null, exclude: [...authors, ...(opts.prAuthor ?? [])] });
        }
        results.push({ repo: label, dir: childDir, report });
    }
    if (format === "json") {
        console.log(JSON.stringify({
            workspace: true,
            repos: results.map(({ repo, report }) => ({ repo, ...report })),
            ...(missing.length ? { missing } : {}),
        }, null, 2));
        return;
    }
    if (results.length === 0) {
        if (format === "mermaid") console.log("%% no dependents to draw");
        else process.stdout.write(`workspace blast — no changed files across ${repos.length} repo(s)\n`);
        return;
    }
    if (format === "mermaid") {
        console.log(results.map(({ repo, report }) => `%% ${repo}/\n${mermaidDiagram(report) ?? "%% no dependents to draw"}`).join("\n\n"));
        return;
    }
    const sections = results.map(({ repo, dir: childDir, report }) =>
        `## ${repo}/\n${(format === "markdown" ? markdownReport(report, { root: childDir }) : textReport(report)).trimEnd()}`,
    );
    process.stdout.write(`${sections.join("\n\n")}\n`);
}

export async function runBlastCommand(dir, opts) {
    const root = resolve(dir);
    const contextDir = contextDirFor(root, opts.globalDir);
    let format, depth;
    try {
        format = resolveCliChoice(opts.format, "--format", ALLOWED_FORMATS, "text");
        depth = resolveCliDepth(opts.depth, DEFAULT_DEPTH);
    } catch (err) {
        if (err && typeof err === "object" && (err.cliJson || Number.isInteger(err.exitCode))) {
            if (opts.json && err.cliJson) console.log(JSON.stringify(err.cliJson, null, 2));
            else console.error(err.message);
            process.exit(err.exitCode ?? 1);
        }
        throw err;
    }
    if (readWorkspaceMeta(root, opts.globalDir)) {
        return runWorkspaceBlastCommand(root, format, depth, opts);
    }
    const graph = loadGraphCached(contextDir);
    if (!graph) { console.error(`✗ no graph found at ${contextDir} — run \`plexer build\` first`); process.exit(1); }
    if (opts.base !== undefined && !refExists(root, opts.base)) {
        console.error(`✗ base ref "${opts.base}" is not in this checkout.\n  In CI, fetch enough history for the merge base: actions/checkout with \`fetch-depth: 0\`.`);
        process.exit(1);
    }
    const diff = changedFiles(root, opts.base);
    if (!diff) { console.error(`✗ could not read a diff in ${root} — is this a git repository?`); process.exit(1); }
    await warmBlastGrammars(diff, graph);
    const report = blastRadiusIn(graph, contextDir, diff.files, diff.basis, depth, { rootDir: root, baseRef: diff.baseRef });
    await fuseLspIntoBlastReport(report, graph, root, opts);
    if (opts.owners !== false) {
        const { attachOwners, diffAuthors, localIdentity } = await import("./owners.js");
        const authors = opts.base === undefined ? localIdentity(root) : diffAuthors(root, opts.base);
        attachOwners(root, report, { contextDir, headSha: report._headSha ?? null, exclude: [...authors, ...(opts.prAuthor ?? [])] });
    }
    if (opts.exportViz) {
        if (typeof opts.exportVizFn !== "function") throw new Error("blast --export-viz requires exportVizFn callback from CLI host");
        const { fileURLToPath } = await import("node:url");
        const { blastVizGraph } = await import("./viz.js");
        const out = opts.exportVizFn({
            rootDir: root, contextDir, viewerDir: fileURLToPath(new URL("../viewer/", import.meta.url)),
            outDir: resolve(opts.exportViz), repoName: repoLabel(root), subtitle: opts.title,
            contextGraph: blastVizGraph(report, { root }), tabs: ["context"],
        });
        console.error(`• --export-viz: ${out.file} (${Math.round(out.bytes / 1024)} kB, ${out.contextNodes} areas, ${out.codeNodes} code nodes)`);
    }
    if (format === "json") console.log(JSON.stringify(report, null, 2));
    else if (format === "mermaid") console.log(mermaidDiagram(report) ?? "%% no dependents to draw");
    else process.stdout.write(format === "markdown" ? markdownReport(report, { root }) : textReport(report));
}

function repoLabel(root) {
    const url = git(root, ["remote", "get-url", "origin"])?.trim();
    const name = url ? url.replace(/\.git$/, "").split(/[/:]/).pop() : "";
    return name || basename(root);
}
