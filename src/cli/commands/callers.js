/** `callers`, `callees` and `impact`. */
import { resolve } from "node:path";
import { contextDirFor } from "../../util/paths.js";
import { loadGraphCached } from "../../context/graph-store.js";
import { readWorkspaceMeta } from "../../context/workspace-path.js";
import {
    CALLERS_BUDGET_BYTES,
    CALLERS_FULL_BUDGET_BYTES,
    callersJson,
    findCallers,
    formatCallers,
    notFoundMessage,
} from "../../graph/callers.js";
import { fuseLspReferencesForSymbol, mergeLspHitsIntoCallers } from "../../lsp/fuse.js";
import { fileReader } from "../../util/spans.js";
import { capCliTextOutput } from "../argv.js";
import {
    parseChoiceOption,
    parseDepthOption,
    parseNonNegIntOption,
    readSeenSpans,
    rememberShownSource,
} from "./context.js";

/** Adds what a running language server knows. `--lsp` starts one if there is none. */
async function addLanguageServerHits(entries, root, graph, opts, sharedPool) {
    const ownPool =
        !sharedPool && opts.lsp
            ? (await import("../../lsp/pool.js")).createLspPool({ maxServers: 2, idleMs: 60_000 })
            : null;
    const lspPool = sharedPool ?? ownPool,
        deadline = Date.now() + (opts.lsp ? 5000 : 400);
    if (!lspPool) return;
    try {
        for (const entry of entries.filter(({ symbol }) => symbol && symbol.kind !== "file")) {
            const timeoutMs = deadline - Date.now();
            if (timeoutMs <= 0) break;
            const { used, hits } = await fuseLspReferencesForSymbol({
                lspPool,
                repoRoot: root,
                graph,
                symbol: entry.symbol,
                forceWarm: Boolean(opts.lsp),
                timeoutMs,
            });
            if (!used) continue;
            entry.hits = mergeLspHitsIntoCallers(entry.hits, hits);
            const known = new Set(entry.hits.map(({ node }) => node?.path));
            entry.possible = entry.possible.filter(({ path }) => !known.has(path));
        }
    } finally {
        await ownPool?.shutdownAll();
    }
}

function parseCallersRequestOptions(ctx, opts) {
    const direction =
        parseChoiceOption(ctx.invokedName === "callees" ? "out" : opts.direction, "--direction", ["in", "out"], ctx) ??
        "in";
    const confidence = opts.all ? "all" : parseChoiceOption(opts.confidence, "--confidence", ["extracted", "all"], ctx);
    const depth = parseDepthOption(opts.depth, "--depth", ctx) ?? (ctx.invokedName === "impact" ? 2 : 1);
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 128);
    const maxLines = parseNonNegIntOption(opts.maxLines, "--max-lines", ctx, 1);
    if (
        (opts.maxBytes !== undefined && maxBytes === undefined) ||
        (opts.maxLines !== undefined && maxLines === undefined)
    )
        return null;
    return {
        direction,
        maxBytes,
        maxLines,
        asked: {
            direction,
            confidence,
            depth,
            in: opts.in,
            limit: parseNonNegIntOption(opts.limit, "--limit", ctx, 1),
            links: Boolean(opts.links),
        },
    };
}

async function runWorkspaceCallers(ctx, { root, globalDir, queries, opts, asked, shown, capText, fail }) {
    const { federateCallers } = await import("../../workspace/workspace.js");
    let answer;
    try {
        answer = federateCallers(root, globalDir, queries, { ...asked, ...shown });
    } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
    }
    if (!answer.found) return fail(answer.text);
    if (opts.json) {
        return ctx.outLine(
            JSON.stringify(
                {
                    query: queries.length === 1 ? queries[0] : queries,
                    matches: answer.matches,
                    ...(answer.coverage ? { note: answer.coverage } : {}),
                },
                null,
                2,
            ),
        );
    }
    const cappedWs = capText(answer.text);
    ctx.writeOut(cappedWs);
    if (cappedWs === answer.text) {
        for (const { repo, text } of answer.blocks) await rememberShownSource(ctx, root, text, `${repo}/`);
    }
    return undefined;
}

export async function runCallersAction(ctx, symbolsArg, opts) {
    const { rawList, dirArg } = ctx.splitTrailingDir(symbolsArg);
    const queries = rawList.flatMap((arg) =>
        String(arg)
            .split(",")
            .map((name) => name.trim())
            .filter(Boolean),
    );
    const dir = ctx.queryRoot(dirArg),
        globalDir = ctx.getGlobalDir(),
        root = resolve(ctx.cwd, dir);
    const parsed = parseCallersRequestOptions(ctx, opts);
    if (!parsed) return undefined;
    const { direction, maxBytes, maxLines, asked } = parsed;
    await ctx.refreshBefore(dir, opts, {
        bounded: true,
        targetPaths: queries.filter((name) => name.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(name)),
    });
    const seenSpans = opts.full || opts.json ? null : await readSeenSpans(ctx, root);
    const shown = {
        direction,
        source: Boolean(opts.full) || opts.source !== false,
        seenSpans,
        budgetBytes: maxBytes ?? (opts.full ? CALLERS_FULL_BUDGET_BYTES : CALLERS_BUDGET_BYTES),
    };
    const capText = (t) =>
        maxBytes !== undefined || maxLines !== undefined ? capCliTextOutput(t, { maxLines, maxBytes }) : t;
    const fail = (message) => {
        ctx.errLine(`✗ ${message}`);
        ctx.exit(1);
    };

    if (readWorkspaceMeta(dir, globalDir)) {
        return runWorkspaceCallers(ctx, { root, globalDir, queries, opts, asked, shown, capText, fail });
    }

    const contextDir = contextDirFor(root, globalDir),
        graph = loadGraphCached(contextDir),
        read = fileReader(root);
    if (!graph) return fail(`no index at ${contextDir}. Run \`plexer build\` first.`);
    let entries;
    try {
        entries = findCallers(graph, read, queries, { ...asked, contextDir });
    } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
    }
    const isAnswer = ({ symbol, possible }) => symbol || possible.length > 0;
    for (const entry of entries.filter((entry) => !isAnswer(entry))) ctx.errLine(`✗ ${notFoundMessage(entry)}`);
    entries = entries.filter(isAnswer);
    if (!entries.length) return ctx.exit(1);
    if (direction === "in" && opts.lsp !== false)
        await addLanguageServerHits(entries, root, graph, opts, ctx.io?.lspPool);
    if (opts.json)
        return ctx.outLine(
            JSON.stringify(
                {
                    query: queries.length === 1 ? queries[0] : queries,
                    matches: entries.map((entry) => callersJson(entry)),
                },
                null,
                2,
            ),
        );
    const text = capText(formatCallers(entries, read, shown));
    ctx.writeOut(text);
    await rememberShownSource(ctx, root, text);
    return undefined;
}
