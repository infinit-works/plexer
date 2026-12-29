import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { describeBreak } from "../../blast/breaks.js";
import { contextDirFor, isTestPath, toPosixPath } from "../../util/paths.js";
import { fuseLspReferencesForSymbol } from "../../lsp/fuse.js";
import { capCliTextOutput, captureExternalStdout } from "../argv.js";
import { parseChoiceOption, parseDepthOption, parseNonNegIntOption } from "./context.js";
import { plural } from "../../util/spans.js";

function formatSymbolPostEditImpactBlock(res) {
    const { symbols, callers, tests, driftLinks, totals = {} } = res;
    const more = (list, total) => (total > list.length ? ` (+${total - list.length} more)` : ""),
        count = (list, total) => (total > list.length ? `${list.length} of ${total}` : list.length);
    const lines = [
        res.deleted ? `${res.file} [deleted]` : res.file,
        `  symbols: ${symbols.length ? symbols.map((s) => `${s.name} (${s.kind} ${s.span})`).join(", ") + more(symbols, totals.symbols) : "(file-level)"}`,
    ];
    for (const found of res.contractBreaks ?? []) lines.push(`  ⚠ contract break: ${describeBreak(found)}`);
    if (res.isUnchecked) lines.push("  not checked for broken callers: the diff is too large");
    if (callers.length) {
        lines.push(
            `  ${res.deleted ? "⚠ " : ""}callers (${count(callers, totals.callers)})${res.deleted ? ", still using the deleted file" : ""}:`,
        );
        for (const c of callers)
            lines.push(
                `    ← ${c.file}:${c.line} · ${c.symbol} (${c.relation}${c.lspVerified ? ", language server" : ""})${c.snippet ? `: ${c.snippet}` : ""}`,
            );
    } else lines.push("  callers: none");
    if (tests.length) lines.push(`  tests (${count(tests, totals.tests)}): ${tests.join(", ")}`);
    if (driftLinks.length)
        lines.push(
            `  linked files (${count(driftLinks, totals.driftLinks)}): ${driftLinks.map((d) => `${d.target} (${d.relation})`).join(", ")}`,
        );
    return lines.join("\n");
}

const MAX_SCOPED_BLAST_LSP_SEEDS = 4;
/** How many callers, tests and linked files a file shows without `--limit`. */
const MAX_LISTED = 10;

function resolveScopedLspSeeds(graph, impact) {
    const pathNodes = graph._nodesByPath?.get(impact.file) ?? (graph.nodes ?? []).filter((n) => n.path === impact.file);
    const seedNodes = [],
        seenIds = new Set();
    for (const sym of impact.symbols) {
        const match =
            pathNodes.find((n) => n.name === sym.name && (!sym.span || n.span === sym.span) && n.kind !== "file") ??
            pathNodes.find((n) => n.name === sym.name && n.kind !== "file");
        if (match && !seenIds.has(match.id)) {
            seenIds.add(match.id);
            seedNodes.push(match);
            if (seedNodes.length >= MAX_SCOPED_BLAST_LSP_SEEDS) break;
        }
    }
    return seedNodes;
}

function mergeScopedLspHits(impact, collectedHits, limit) {
    const callers = [...(impact.callers ?? [])],
        tests = [...(impact.tests ?? [])],
        testSet = new Set(tests);
    let applied = false;
    for (const lh of collectedHits) {
        const node = lh.node;
        if (!node?.path || node.path === impact.file) continue;
        if (isTestPath(node.path)) {
            if (!testSet.has(node.path)) {
                testSet.add(node.path);
                tests.push(node.path);
                applied = true;
            }
            continue;
        }
        const line =
            (Array.isArray(lh.sites) && lh.sites[0]) || Number(String(node.span || "").match(/^L(\d+)/)?.[1]) || 1;
        const existing = callers.find((c) => c.file === node.path && (c.symbol === node.name || c.line === line));
        if (existing) {
            existing.lspVerified = true;
            existing.confidence = "exact";
            applied = true;
            continue;
        }
        callers.push({
            symbol: node.name || node.path.split("/").pop(),
            file: node.path,
            line,
            snippet: "",
            relation: lh.via || "lsp_reference",
            via: lh.via || "lsp_reference",
            confidence: "exact",
            lspVerified: true,
        });
        applied = true;
    }
    if (!applied) return impact;
    const orderedCallers = [...callers.filter((c) => c.lspVerified), ...callers.filter((c) => !c.lspVerified)];
    const callerCap = limit
        ? Math.max(limit, orderedCallers.filter((c) => c.lspVerified).length)
        : orderedCallers.length;
    const finalCallers = orderedCallers.slice(0, callerCap);
    const finalTests = limit ? tests.slice(0, Math.max(limit, tests.length)) : tests;
    return {
        ...impact,
        callers: finalCallers,
        tests: finalTests,
        totals: {
            ...impact.totals,
            callers: Math.max(impact.totals.callers, orderedCallers.length),
            tests: Math.max(impact.totals.tests, finalTests.length),
        },
    };
}

async function fuseLspIntoScopedImpact(impact, graph, root, opts, sharedPool, limit) {
    if (opts?.lsp === false || (!sharedPool && opts?.lsp !== true) || !impact?.symbols?.length || impact.deleted)
        return impact;
    const seedNodes = resolveScopedLspSeeds(graph, impact);
    if (seedNodes.length === 0) return impact;
    const pool =
        sharedPool ??
        (opts.lsp === true
            ? (await import("../../lsp/pool.js")).createLspPool({ maxServers: 2, idleMs: 60_000 })
            : null);
    if (!pool) return impact;
    const deadline = Date.now() + (opts.lsp ? 5000 : 400);
    const collectedHits = [];
    try {
        for (const seed of seedNodes) {
            const remaining = deadline - Date.now();
            if (remaining <= 20) break;
            const fused = await fuseLspReferencesForSymbol({
                lspPool: pool,
                repoRoot: root,
                graph,
                symbol: seed,
                forceWarm: Boolean(opts.lsp),
                timeoutMs: remaining,
            });
            if (fused?.used && fused.hits?.length) collectedHits.push(...fused.hits);
        }
    } finally {
        if (!sharedPool) await pool.shutdownAll();
    }
    return collectedHits.length > 0 ? mergeScopedLspHits(impact, collectedHits, limit) : impact;
}

const isDeletedDiffEntry = (root, entry) => entry.status === "deleted" || !existsSync(join(root, entry.path));

async function readValidatedDiff(ctx, root, baseRef) {
    const { changedFiles, refExists } = await import("../../blast/diff.js");
    if (baseRef !== undefined && !refExists(root, baseRef)) {
        ctx.errLine(`✗ base ref "${baseRef}" is not in this checkout.`);
        ctx.exit(1);
        return null;
    }
    const diff = changedFiles(root, baseRef);
    if (!diff) {
        ctx.errLine(`✗ could not read a diff in ${root} — is this a git repository?`);
        ctx.exit(1);
        return null;
    }
    return diff;
}

/**
 * Gives for a file of the diff what its change broke, as `{ contractBreaks }`, or `{ isUnchecked }` when there was no
 * time to find out.
 */
async function breaksOfDiff(root, diff, graph) {
    const [{ warmBlastGrammars }, { findDiffBreaks }] = await Promise.all([
        import("../../blast/blast.js"),
        import("../../blast/breaks.js"),
    ]);
    await warmBlastGrammars(diff.files, graph);
    const found = findDiffBreaks(root, diff.files, { baseRef: diff.baseRef });
    return ({ path, oldPath }) => {
        const contractBreaks = found.breaks.filter(({ file }) => file === path || file === oldPath);
        return {
            ...(contractBreaks.length ? { contractBreaks } : {}),
            ...(found.unchecked.includes(path) ? { isUnchecked: true } : {}),
        };
    };
}

async function runScopedSymbolBlast(ctx, root, contextDir, opts, baseRef, precomputed = {}) {
    const limit = precomputed.limit ?? parseNonNegIntOption(opts.limit, "--limit", ctx, 1) ?? MAX_LISTED;
    const [{ loadGraphCached }, { computeSymbolPostEditImpact }] = await Promise.all([
        import("../../context/graph-store.js"),
        import("../../blast/blast.js"),
    ]);
    const graph = loadGraphCached(contextDir);
    if (!graph) {
        ctx.errLine(`✗ no graph found at ${contextDir} — run \`plexer build\` first`);
        ctx.exit(1);
        return;
    }
    const sharedPool = ctx.io?.lspPool ?? null;
    if (Array.isArray(opts.files) && opts.files.length > 0) {
        const impacts = [];
        for (const fPath of opts.files) {
            const relFile = toPosixPath(
                isAbsolute(fPath) ? relative(root, fPath) : relative(root, resolve(ctx.cwd, fPath)),
            ).replace(/^\.\//, "");
            const baseRes = computeSymbolPostEditImpact(graph, root, { file: relFile, limit });
            impacts.push(await fuseLspIntoScopedImpact(baseRes, graph, root, opts, sharedPool, limit));
        }
        if (opts.json || opts.format === "json")
            return ctx.outLine(JSON.stringify(impacts.length === 1 ? impacts[0] : { files: impacts }, null, 2));
        return ctx.outLine(impacts.map(formatSymbolPostEditImpactBlock).join("\n\n"));
    }
    if (opts.file) {
        const relFile = toPosixPath(
            isAbsolute(opts.file) ? relative(root, opts.file) : relative(root, resolve(ctx.cwd, opts.file)),
        ).replace(/^\.\//, "");
        const baseRes = computeSymbolPostEditImpact(graph, root, { file: relFile, limit });
        const res = await fuseLspIntoScopedImpact(baseRes, graph, root, opts, sharedPool, limit);
        return ctx.outLine(
            opts.json || opts.format === "json" ? JSON.stringify(res, null, 2) : formatSymbolPostEditImpactBlock(res),
        );
    }
    const diff = precomputed.diff ?? (await readValidatedDiff(ctx, root, baseRef));
    if (!diff) return;
    const deletedImpacts = precomputed.deletedImpacts ?? new Map();
    const impacts = [],
        breaks = await breaksOfDiff(root, diff, graph);
    for (const f of diff.files) {
        if (deletedImpacts.has(f.path)) {
            impacts.push({ ...deletedImpacts.get(f.path), ...breaks(f) });
            continue;
        }
        if (f.status === "deleted") {
            impacts.push({
                ...computeSymbolPostEditImpact(graph, root, {
                    file: f.path,
                    diffLines: f.oldRanges?.length ? f.oldRanges : undefined,
                    limit,
                }),
                status: "deleted",
                deleted: true,
                ...breaks(f),
            });
            continue;
        }
        const baseImp = computeSymbolPostEditImpact(graph, root, {
            file: f.path,
            diffLines: f.ranges,
            limit,
            sameFile: true,
        });
        impacts.push({
            ...(await fuseLspIntoScopedImpact(baseImp, graph, root, opts, sharedPool, limit)),
            ...breaks(f),
        });
    }
    if (opts.json || opts.format === "json")
        return ctx.outLine(JSON.stringify({ basis: diff.basis, baseRef: diff.baseRef, files: impacts }, null, 2));
    ctx.outLine(
        impacts.length === 0
            ? `No changed files (${diff.basis}).`
            : `blast (${diff.basis}):\n\n${impacts.map(formatSymbolPostEditImpactBlock).join("\n\n")}`,
    );
}

async function resolvePositionalBlastFiles(ctx, posArgs, opts) {
    if (opts.file || opts.diff !== undefined || opts.base !== undefined || !posArgs.length)
        return { files: [], rest: posArgs };
    const defaultRoot = resolve(ctx.cwd, ctx.queryRoot(undefined));
    const { refExists } = await import("../../blast/diff.js");
    const files = [];
    for (const arg of posArgs) {
        if (ctx.isBlastRepoDir(arg)) return { files: [], rest: posArgs };
        const cwdCand = isAbsolute(arg) ? arg : resolve(ctx.cwd, arg),
            rootCand = resolve(defaultRoot, arg);
        const matched = statSync(cwdCand, { throwIfNoEntry: false })?.isFile()
            ? cwdCand
            : statSync(rootCand, { throwIfNoEntry: false })?.isFile()
              ? rootCand
              : null;
        if (!matched || refExists(defaultRoot, arg)) return { files: [], rest: posArgs };
        files.push(matched);
    }
    return { files, rest: [] };
}

async function refreshWorkspaceChildRepo(ctx, childDir, globalDir, opts, targetPaths) {
    if (!globalDir) {
        await ctx.refreshBefore(childDir, opts, { bounded: true, targetPaths });
        return;
    }
    if (opts.refresh === false) return;
    const { ensureFreshGraph, refreshNote } = await import("../../graph/refresh.js");
    const lockOpt = ctx.io.refreshLockWaitMs !== undefined ? { lockWaitMs: ctx.io.refreshLockWaitMs } : {};
    const note = refreshNote(
        await ensureFreshGraph(childDir, {
            contextDir: undefined,
            disabled: false,
            probeDrift: ctx.io.probeDrift,
            coldBuild: ctx.io.coldBuild,
            ...lockOpt,
        }),
    );
    if (note) ctx.errLine(note);
}

async function executeWorkspaceFileBlast(ctx, root, globalDir, repos, missing, requestedFiles, opts, diffBase, limit) {
    const { matchRepoLabelPrefix } = await import("../../workspace/workspace.js");
    const labels = repos.map((r) => r.label);
    const resolvedEntries = [];
    const byRepo = new Map();
    for (const reqFile of requestedFiles) {
        const relFromRoot = toPosixPath(
            isAbsolute(reqFile) ? relative(root, reqFile) : relative(root, resolve(ctx.cwd, reqFile)),
        ).replace(/^\.\//, "");
        const mm = matchRepoLabelPrefix(relFromRoot, missing);
        if (mm?.rest) {
            ctx.errLine(`✗ workspace repo "${mm.label}" is not built — run \`plexer build\` in ${mm.label}/`);
            ctx.exit(1);
            return;
        }
        const dm = matchRepoLabelPrefix(relFromRoot, labels);
        const dr = dm?.rest ? repos.find((r) => r.label === dm.label) : null;
        if (!dr) {
            ctx.errLine(`✗ file "${reqFile}" does not match any built workspace repo`);
            ctx.exit(1);
            return;
        }
        resolvedEntries.push({ repo: dr, rel: dm.rest, abs: resolve(dr.dir, dm.rest) });
        const group = byRepo.get(dr.label) ?? { repo: dr, rels: [] };
        group.rels.push(dm.rest);
        byRepo.set(dr.label, group);
    }
    if (resolvedEntries.length === 1) {
        const { repo: dr, rel } = resolvedEntries[0];
        await refreshWorkspaceChildRepo(ctx, dr.dir, globalDir, opts, [rel]);
        const [{ loadGraphCached }, { computeSymbolPostEditImpact }] = await Promise.all([
            import("../../context/graph-store.js"),
            import("../../blast/blast.js"),
        ]);
        const g = loadGraphCached(contextDirFor(dr.dir));
        if (!g) {
            ctx.errLine(`✗ no graph found at ${contextDirFor(dr.dir)} — run \`plexer build\` first`);
            ctx.exit(1);
            return;
        }
        const baseRes = computeSymbolPostEditImpact(g, dr.dir, { file: rel, limit });
        const fused = await fuseLspIntoScopedImpact(baseRes, g, dr.dir, opts, ctx.io?.lspPool ?? null, limit);
        const prefixed = { ...fused, file: `${dr.label}/${fused.file}` };
        if (opts.json || opts.format === "json") return ctx.outLine(JSON.stringify(prefixed, null, 2));
        return ctx.outLine(formatSymbolPostEditImpactBlock(prefixed));
    }
    const [{ loadGraphCached }, { computeSymbolPostEditImpact }] = await Promise.all([
        import("../../context/graph-store.js"),
        import("../../blast/blast.js"),
    ]);
    const sharedPool = ctx.io?.lspPool ?? null;
    const repoImpacts = [];
    for (const { repo: dr, rels } of byRepo.values()) {
        await refreshWorkspaceChildRepo(ctx, dr.dir, globalDir, opts, rels);
        const childCtxDir = contextDirFor(dr.dir);
        const g = loadGraphCached(childCtxDir);
        if (!g) {
            ctx.errLine(`✗ no graph found at ${childCtxDir} — run \`plexer build\` first`);
            ctx.exit(1);
            return;
        }
        const files = [];
        for (const rel of rels) {
            const baseRes = computeSymbolPostEditImpact(g, dr.dir, { file: rel, limit });
            const fused = await fuseLspIntoScopedImpact(baseRes, g, dr.dir, opts, sharedPool, limit);
            files.push({ ...fused, file: `${dr.label}/${fused.file}` });
        }
        repoImpacts.push({ repo: dr.label, files });
    }
    if (opts.json || opts.format === "json") {
        const flatFiles = repoImpacts.flatMap((ri) => ri.files);
        return ctx.outLine(
            JSON.stringify(
                { workspace: true, repos: repoImpacts, files: flatFiles, ...(missing.length ? { missing } : {}) },
                null,
                2,
            ),
        );
    }
    ctx.outLine(
        repoImpacts
            .map((ri) => `## ${ri.repo}/\n\n${ri.files.map(formatSymbolPostEditImpactBlock).join("\n\n")}`)
            .join("\n\n"),
    );
}

async function executeWorkspaceDiffBlast(ctx, repos, missing, opts, diffBase, limit) {
    const [{ loadGraphCached }, { computeSymbolPostEditImpact }, { changedFiles }] = await Promise.all([
        import("../../context/graph-store.js"),
        import("../../blast/blast.js"),
        import("../../blast/diff.js"),
    ]);
    const repoImpacts = [];
    for (const r of repos) {
        const diff = changedFiles(r.dir, diffBase);
        if (!diff || diff.files.length === 0) continue;
        const g = loadGraphCached(contextDirFor(r.dir));
        if (!g) continue;
        const breaks = await breaksOfDiff(r.dir, diff, g);
        const files = diff.files.map((f) => {
            const imp =
                f.status === "deleted"
                    ? {
                          ...computeSymbolPostEditImpact(g, r.dir, {
                              file: f.path,
                              diffLines: f.oldRanges?.length ? f.oldRanges : undefined,
                              limit,
                          }),
                          status: "deleted",
                          deleted: true,
                      }
                    : computeSymbolPostEditImpact(g, r.dir, {
                          file: f.path,
                          diffLines: f.ranges,
                          limit,
                          sameFile: true,
                      });
            return { ...imp, file: `${r.label}/${imp.file}`, ...breaks(f) };
        });
        repoImpacts.push({ repo: r.label, basis: diff.basis, baseRef: diff.baseRef, files });
    }
    if (opts.json || opts.format === "json") {
        return ctx.outLine(
            JSON.stringify({ workspace: true, repos: repoImpacts, ...(missing.length ? { missing } : {}) }, null, 2),
        );
    }
    if (repoImpacts.length === 0)
        return ctx.outLine(`No changed files across ${plural(repos.length, "workspace repo")}.`);
    ctx.outLine(
        repoImpacts
            .map(
                (ri) =>
                    `## ${ri.repo}/ (${ri.basis}):\n\n${ri.files.map(formatSymbolPostEditImpactBlock).join("\n\n")}`,
            )
            .join("\n\n"),
    );
}

async function executeWorkspaceBlast(ctx, root, globalDir, opts, diffBase, limit) {
    const { listWorkspaceRepos } = await import("../../workspace/workspace.js");
    const { repos, missing } = listWorkspaceRepos(root, globalDir);
    if (repos.length === 0) {
        ctx.errLine(`✗ no built graphs found in workspace ${root} — run \`plexer build\` first`);
        ctx.exit(1);
        return;
    }
    const requestedFiles = opts.files?.length ? opts.files : opts.file ? [opts.file] : [];
    if (requestedFiles.length > 0) {
        return executeWorkspaceFileBlast(ctx, root, globalDir, repos, missing, requestedFiles, opts, diffBase, limit);
    }
    return executeWorkspaceDiffBlast(ctx, repos, missing, opts, diffBase, limit);
}

async function runWithCappedBlastOutput(ctx, caps, fn) {
    if (caps.maxBytes === undefined && caps.maxLines === undefined) return fn(ctx);
    let captured = "";
    const wrapped = {
        ...ctx,
        writeOut: (chunk) => {
            captured += String(chunk ?? "");
        },
        outLine: (line = "") => {
            captured += `${line}\n`;
        },
    };
    try {
        return await fn(wrapped);
    } finally {
        if (captured) ctx.writeOut(capCliTextOutput(captured, caps));
    }
}

async function runExternalBlastCapped(ctx, caps, fn) {
    if (caps.maxBytes === undefined && caps.maxLines === undefined) return ctx.runExternal(fn);
    const captured = await captureExternalStdout(ctx, fn);
    if (captured) ctx.writeOut(capCliTextOutput(captured, caps));
}

async function collectDeletedDiffImpacts(root, contextDir, preDiff, limit) {
    const deletedPaths = new Set(preDiff.files.filter((f) => isDeletedDiffEntry(root, f)).map((f) => f.path));
    if (deletedPaths.size === 0) return undefined;
    const [{ loadGraphCached }, { computeSymbolPostEditImpact }] = await Promise.all([
        import("../../context/graph-store.js"),
        import("../../blast/blast.js"),
    ]);
    const preGraph = loadGraphCached(contextDir);
    const deletedImpacts = new Map();
    for (const f of preDiff.files) {
        if (!deletedPaths.has(f.path)) continue;
        const baseImpact = preGraph
            ? computeSymbolPostEditImpact(preGraph, root, {
                  file: f.path,
                  diffLines: f.oldRanges?.length ? f.oldRanges : undefined,
                  limit,
              })
            : { file: f.path, symbols: [], callers: [], tests: [], driftLinks: [] };
        deletedImpacts.set(f.path, {
            ...baseImpact,
            callers: baseImpact.callers.filter((c) => !deletedPaths.has(c.file)),
            status: "deleted",
            deleted: true,
        });
    }
    return deletedImpacts;
}

async function runScopedBlastRoute(ctx, { firstArg, opts, caps }) {
    const dir = ctx.queryRoot(firstArg && ctx.isBlastRepoDir(firstArg) ? firstArg : undefined);
    const root = resolve(ctx.cwd, dir),
        globalDir = ctx.getGlobalDir(),
        contextDir = contextDirFor(root, globalDir);
    const diffBase = typeof opts.diff === "string" ? opts.diff : opts.base;
    const limit = parseNonNegIntOption(opts.limit, "--limit", ctx, 1) ?? MAX_LISTED;
    const { readWorkspaceMeta } = await import("../../context/workspace-path.js");
    if (readWorkspaceMeta(root, globalDir)) {
        return runWithCappedBlastOutput(ctx, caps, (c) =>
            executeWorkspaceBlast(c, root, globalDir, opts, diffBase, limit),
        );
    }
    let preDiff, deletedImpacts;
    if (!opts.file && opts.diff !== undefined) {
        preDiff = await readValidatedDiff(ctx, root, diffBase);
        if (!preDiff) return undefined;
        deletedImpacts = await collectDeletedDiffImpacts(root, contextDir, preDiff, limit);
    }
    const refreshTargets = opts.files?.length ? opts.files : opts.file ? [opts.file] : [];
    await ctx.refreshBefore(dir, opts, { bounded: refreshTargets.length > 0, targetPaths: refreshTargets });
    return runWithCappedBlastOutput(ctx, caps, (c) =>
        runScopedSymbolBlast(c, root, contextDir, opts, diffBase, { limit, diff: preDiff, deletedImpacts }),
    );
}

function resolveFullBlastArgs(ctx, firstArg, secondArg, opts) {
    if (secondArg !== undefined) {
        if (opts.base !== undefined) {
            ctx.errLine(`✗ cannot pass both --base "${opts.base}" and a positional base ref "${firstArg}"`);
            ctx.exit(1);
            return null;
        }
        return { base: firstArg, dirArg: secondArg };
    }
    if (firstArg === undefined) return { base: opts.base, dirArg: undefined };
    return opts.base !== undefined || ctx.isBlastRepoDir(firstArg)
        ? { base: opts.base, dirArg: firstArg }
        : { base: firstArg, dirArg: undefined };
}

export async function executeBlastAction(ctx, targetsArg, maybeSecond, maybeOpts) {
    const isArrayCall = Array.isArray(targetsArg);
    const posArgs = isArrayCall
        ? targetsArg.filter((a) => a !== undefined)
        : [targetsArg, maybeSecond].filter((a) => a !== undefined);
    let opts = isArrayCall ? maybeSecond || {} : maybeOpts || {};
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 128);
    const maxLines = parseNonNegIntOption(opts.maxLines, "--max-lines", ctx, 1);
    if (
        (opts.maxBytes !== undefined && maxBytes === undefined) ||
        (opts.maxLines !== undefined && maxLines === undefined)
    )
        return;
    const caps =
        opts.json || opts.format === "json" ? { maxBytes: undefined, maxLines: undefined } : { maxBytes, maxLines };
    const { files: posFiles, rest } = await resolvePositionalBlastFiles(ctx, posArgs, opts);
    if (posFiles.length === 1) opts = { ...opts, file: posFiles[0] };
    else if (posFiles.length > 1) opts = { ...opts, files: posFiles };
    const [firstArg, secondArg] = rest;
    if (opts.file || opts.files?.length || opts.diff !== undefined) {
        return runScopedBlastRoute(ctx, { firstArg, opts, caps });
    }
    const resolved = resolveFullBlastArgs(ctx, firstArg, secondArg, opts);
    if (!resolved) return;
    const dir = ctx.queryRoot(resolved.dirArg);
    await ctx.refreshBefore(dir, opts);
    const format =
        parseChoiceOption(opts.format, "--format", ["text", "markdown", "mermaid", "json"], ctx) ??
        (opts.json ? "json" : opts.markdown ? "markdown" : opts.mermaid ? "mermaid" : "text");
    const depth = parseDepthOption(opts.depth, "--depth", ctx) ?? 2;
    const { runBlastCommand } = await import("../../blast/blast-cli.js");
    const exportVizFn = opts.exportViz ? (await import("../../viz/export.js")).exportViz : undefined;
    await runExternalBlastCapped(ctx, format === "json" ? {} : caps, () =>
        runBlastCommand(dir, {
            base: resolved.base,
            depth,
            format,
            exportViz: opts.exportViz,
            exportVizFn,
            title: opts.title,
            owners: opts.owners,
            prAuthor: opts.prAuthor,
            globalDir: ctx.getGlobalDir(),
            lspPool: opts.lsp === false ? null : ctx.io?.lspPool,
            lsp: opts.lsp === false ? false : Boolean(opts.lsp),
        }),
    );
}
