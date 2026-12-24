import { relative } from "node:path";
import { buildGraph } from "../graph/build.js";
import { contextDirFor, ensureGitignored } from "../context/node-file.js";
import { patchBuildConfig } from "../util/state.js";
import { applySeenSpansFilter, mergeSpan, recordRetrievalSpans } from "../util/spans.js";
import { formatAsk } from "../ask/ask.js";
import { formatGrepResult, runGrepWithRegexFallback, zeroHitNote } from "../search/grep-cli.js";
import { federateAsk, federateCallers, federateCheck, federateGrep, federateMap, splitWorkspace, workspacePath } from "./workspace.js";

const WORKSPACE_CALLERS_SEEN_CAP_BYTES = 9500;

function failCli(err) {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
}

export async function runWorkspaceBuild(root, opts) {
    const { children } = await splitWorkspace(root, opts.override, async (childDir, childName) => {
        const patch = {};
        if (opts.includeDirs?.length) patch.includeDirs = opts.includeDirs;
        if (opts.followSubmodules !== undefined) patch.followSubmodules = opts.followSubmodules;
        if (opts.followNestedRepos !== undefined) patch.followNestedRepos = opts.followNestedRepos;
        if (Object.keys(patch).length > 0) patchBuildConfig(childDir, patch);
        const g = await buildGraph(childDir, { reuse: opts.reuse, extensions: opts.extensions, exportWiring: Boolean(opts.exportWiring) });
        console.log(`✓ ${childName}/: ${g.nodes} nodes, ${g.edges} edges, ${g.cards} cards [${g.languages.join(", ")}]`);
        for (const e of g.errors) console.error(`✗ ${childName}/: ${e}`);
    }, ({ children: list }) => console.error(`building ${list.length} workspace repos: ${list.join(", ")}`));
    const wsRel = relative(root, workspacePath(root, opts.override)) || "plexer/workspace.json";
    ensureGitignored(root, contextDirFor(root, opts.override));
    console.log(`✓ workspace: ${children.length} repos federated → ${wsRel}`);
    console.log(`  plexer/ is git-ignored — each teammate runs \`plexer build\` to regenerate it locally.`);
}

export function runWorkspaceAsk(root, override, query, opts) {
    let r;
    try { r = federateAsk(root, override, query, { limit: opts.limit, source: opts.source, full: opts.full, in: opts.in, graphRank: opts.graphRank }); }
    catch (err) { failCli(err); return; }
    if (opts.json) { console.log(JSON.stringify(r, null, 2)); return; }
    const toRender = opts.seenSpans && !opts.full ? (applySeenSpansFilter(r, opts.seenSpans)?.ask ?? r) : r;
    if (opts.seenSpans) recordRetrievalSpans(opts.seenSpans, toRender);
    process.stdout.write(formatAsk(toRender));
}

export function runWorkspaceGrep(root, override, pattern, opts) {
    let result, coverage;
    try {
        ({ result, coverage } = runGrepWithRegexFallback((pat, g) => federateGrep(root, override, pat, {
            ignoreCase: g.ignoreCase, fixed: g.fixed, wordRegexp: g.wordRegexp, context: g.context,
            beforeContext: g.beforeContext, afterContext: g.afterContext, ext: g.ext, maxCount: g.maxCount,
            filesWithMatches: g.filesWithMatches, countOnly: g.countOnly, source: g.source, in: g.in,
        }), pattern, opts));
    } catch (err) { failCli(err); return; }
    if (opts.json) { console.log(JSON.stringify(result, null, 2)); return; }
    if (result.totalHits === 0) { console.error(coverage ? `${zeroHitNote(result)}\n${coverage}` : zeroHitNote(result)); return; }
    process.stdout.write(formatGrepResult(result, {
        explicitContext: Boolean(opts.explicitContext), beforeContext: opts.beforeContext, afterContext: opts.afterContext,
        filesWithMatches: Boolean(opts.filesWithMatches), countOnly: Boolean(opts.countOnly), maxLines: opts.maxLines,
        seenSpans: !opts.explicitContext ? (opts.seenSpans ?? null) : null,
    }));
    if (coverage) console.log(coverage);
}

export function runWorkspaceMap(root, override, opts = {}) {
    const res = federateMap(root, override, { maxDirs: opts.maxDirs, json: opts.json, churn: opts.churn, since: opts.since, analyzeGitHistory: opts.analyzeGitHistory, childCtxDir: opts.childCtxDir });
    if (opts.json) console.log(JSON.stringify(res, null, 2));
    else process.stdout.write(res);
}

export async function runWorkspaceCheck(root, override, opts = {}) {
    const { text, ok, repos, missing } = await federateCheck(root, override, { extensions: opts.extensions, strict: opts.strict, childCtxDir: opts.childCtxDir });
    if (opts.json) console.log(JSON.stringify({ ok, repos, missing }, null, 2));
    else process.stdout.write(text);
    if (!ok) process.exit(1);
}

export function runWorkspaceCallers(root, override, symbol, opts) {
    const shownTargetSpans = !opts.full && !opts.json && opts.seenSpans ? [] : null;
    let res;
    try { res = federateCallers(root, override, symbol, { ...opts, shownTargetSpans }); }
    catch (err) { failCli(err); return; }
    if (!res.found) { console.error(`✗ ${res.text}`); process.exit(1); }
    if (opts.json) { console.log(JSON.stringify({ query: symbol, matches: res.matches, ...(res.coverage ? { note: res.coverage } : {}) }, null, 2)); return; }
    const outText = `${res.text}\n`;
    if (opts.seenSpans && shownTargetSpans && Buffer.byteLength(outText, "utf8") <= WORKSPACE_CALLERS_SEEN_CAP_BYTES) {
        for (const sp of shownTargetSpans) mergeSpan(opts.seenSpans, sp.file, sp.start, sp.end);
    }
    process.stdout.write(outText);
}
