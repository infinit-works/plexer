/**
 * `diff` (AST-semantic git diff), `test` (graph-selected impact test runner),
 * `pack`, `diag`, and `trace` CLI handlers.
 */
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { isOutsideRelativePath } from "../../util/spans.js";
import { parseNonNegIntOption } from "./context.js";

async function loadWorkspaceTarget(root, globalDir) {
    const { readWorkspaceMeta } = await import("../../context/workspace-path.js");
    const ws = readWorkspaceMeta(root, globalDir);
    if (!ws) return null;
    const { listWorkspaceRepos, matchRepoLabelPrefix } = await import("../../workspace/workspace.js");
    const { repos, missing } = listWorkspaceRepos(root, globalDir);
    return { ws, repos, missing, matchRepoLabelPrefix };
}

const stripLeadingDotSlash = (p) => String(p || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");

export async function executeDiffAction(ctx, dirArg, opts) {
    const dir = ctx.queryRoot(dirArg), root = resolve(ctx.cwd, dir), globalDir = ctx.getGlobalDir();
    await ctx.refreshBefore(dir, opts, { bounded: true });
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 256) ?? 6000;
    const depth = parseNonNegIntOption(opts.depth, "--depth", ctx, 1) ?? 1;
    const { computeSemanticDiff, formatSemanticDiff } = await import("../../blast/semantic-diff.js");
    const wsCtx = await loadWorkspaceTarget(root, globalDir);
    if (wsCtx) {
        if (wsCtx.repos.length === 0) {
            ctx.errLine(`✗ no built graphs found in workspace ${root} — run \`plexer build\` first`);
            ctx.exit(1);
            return;
        }
        const results = [];
        for (const r of wsCtx.repos) {
            try {
                const res = await computeSemanticDiff(r.dir, { base: opts.base, contextDir: undefined, depth });
                results.push({ repo: r.label, ...res });
            } catch (err) {
                results.push({ repo: r.label, ok: false, error: err instanceof Error ? err.message : String(err) });
            }
        }
        const hasError = results.some((r) => r.ok === false || Boolean(r.error));
        if (opts.json) {
            ctx.outLine(JSON.stringify({ workspace: true, repos: results, ...(wsCtx.missing.length ? { missing: wsCtx.missing } : {}) }, null, 2));
            if (hasError) ctx.exit(1);
            return;
        }
        const perRepoBytes = Math.max(512, Math.floor(maxBytes / Math.max(1, results.length)));
        const sections = results.map((r) => `## ${r.repo}/\n${r.error ? `✗ ${r.error}` : formatSemanticDiff(r, { maxBytes: perRepoBytes }).trimEnd()}`);
        ctx.outLine(sections.join("\n\n"));
        if (hasError) ctx.exit(1);
        return;
    }
    const res = await computeSemanticDiff(root, { base: opts.base, contextDir: globalDir, depth });
    if (opts.json) { ctx.outLine(JSON.stringify(res, null, 2)); return; }
    ctx.outLine(formatSemanticDiff(res, { maxBytes }));
}

export async function executeTestAction(ctx, targetsArg, opts) {
    const targets = Array.isArray(targetsArg) ? targetsArg.filter(Boolean) : [];
    const dir = ctx.queryRoot("."), root = resolve(ctx.cwd, dir), globalDir = ctx.getGlobalDir();
    await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: targets });
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 256) ?? 6000;
    const timeoutMs = parseNonNegIntOption(opts.timeout, "--timeout", ctx, 1000) ?? 60_000;
    const { runImpactTests, formatImpactTestResult } = await import("../../test-runner/impact-test.js");
    const wsCtx = await loadWorkspaceTarget(root, globalDir);
    if (wsCtx) {
        if (wsCtx.repos.length === 0) {
            ctx.errLine(`✗ no built graphs found in workspace ${root} — run \`plexer build\` first`);
            ctx.exit(1);
            return;
        }
        const labels = wsCtx.repos.map((r) => r.label);
        const byRepo = new Map();
        const unprefixed = [];
        for (const t of targets) {
            const norm = stripLeadingDotSlash(t);
            const mm = wsCtx.matchRepoLabelPrefix(norm, wsCtx.missing);
            if (mm) {
                ctx.errLine(`✗ workspace repo "${mm.label}" is not built — run \`plexer build\` in ${mm.label}/`);
                ctx.exit(1);
                return;
            }
            const dm = wsCtx.matchRepoLabelPrefix(norm, labels);
            if (dm) {
                const list = byRepo.get(dm.label) ?? [];
                if (dm.rest) list.push(dm.rest);
                byRepo.set(dm.label, list);
            } else {
                unprefixed.push(t);
            }
        }
        const selectedRepos = byRepo.size > 0 && unprefixed.length === 0
            ? wsCtx.repos.filter((r) => byRepo.has(r.label))
            : wsCtx.repos;
        const results = [];
        let exitCode = 0;
        for (const r of selectedRepos) {
            const repoTargets = [...(byRepo.get(r.label) ?? []), ...unprefixed];
            const res = await runImpactTests(r.dir, {
                base: opts.base, targets: repoTargets, all: Boolean(opts.all), strict: Boolean(opts.strict),
                dryRun: Boolean(opts.dryRun), contextDir: undefined, maxBytes, timeoutMs,
            });
            if (res.exitCode && !exitCode) exitCode = res.exitCode;
            results.push({ repo: r.label, ...res });
        }
        if (opts.json) {
            ctx.outLine(JSON.stringify({ workspace: true, exitCode, repos: results, ...(wsCtx.missing.length ? { missing: wsCtx.missing } : {}) }, null, 2));
            if (exitCode) ctx.exit(exitCode);
            return;
        }
        ctx.outLine(results.map((r) => `## ${r.repo}/\n${formatImpactTestResult(r).trimEnd()}`).join("\n\n"));
        if (exitCode) ctx.exit(exitCode);
        return;
    }
    const res = await runImpactTests(root, {
        base: opts.base, targets, all: Boolean(opts.all), strict: Boolean(opts.strict),
        dryRun: Boolean(opts.dryRun), contextDir: globalDir, maxBytes, timeoutMs,
    });
    if (opts.json) {
        ctx.outLine(JSON.stringify(res, null, 2));
        if (res.exitCode) ctx.exit(res.exitCode);
        return;
    }
    ctx.outLine(formatImpactTestResult(res));
    if (res.exitCode) ctx.exit(res.exitCode);
}

export async function executeExploreAction(ctx, queryArgs, opts) {
    const dir = ctx.queryRoot("."), root = resolve(ctx.cwd, dir), globalDir = ctx.getGlobalDir();
    const query = (Array.isArray(queryArgs) ? queryArgs : [queryArgs]).filter(Boolean).join(" ");
    await ctx.refreshBefore(dir, opts, { bounded: true });
    const { DEFAULT_EXPLORE_BUDGET_BYTES, explore } = await import("../../graph/explore.js");
    const budgetBytes = parseNonNegIntOption(opts.budget ?? opts.maxBytes, "--budget", ctx, 1000) ?? DEFAULT_EXPLORE_BUDGET_BYTES;
    const print = (result, body) => {
        if (opts.json) ctx.outLine(JSON.stringify(result, null, 2));
        else ctx.writeOut(body);
        if (!result.ok) ctx.exit(1);
    };
    const wsCtx = await loadWorkspaceTarget(root, globalDir);
    if (!wsCtx) {
        const result = explore(root, query, { budgetBytes, contextDir: globalDir });
        print(result, result.text);
        return;
    }
    const answers = wsCtx.repos.map((r) => ({ repo: r.label, ...explore(r.dir, query, { budgetBytes }) })).filter((a) => a.ok)
        .sort((a, b) => Number(b.mode !== "flow") - Number(a.mode !== "flow") || b.score - a.score);
    if (!answers.length) {
        const text = wsCtx.repos.length ? `Nothing in ${wsCtx.repos.length} workspace repos matches "${query}".\n` : "No built graphs in this workspace. Run `plexer build` first.\n";
        print({ ok: false, mode: "empty", query, symbols: [], score: 0, text }, text);
        return;
    }
    const [best, ...others] = answers;
    const elsewhere = others.length ? `\nAlso matches in: ${others.map((a) => a.repo).join(", ")}. Run explore from that repo to see it.\n` : "";
    print({ workspace: true, ...best, otherRepos: others.map((a) => a.repo) }, `## ${best.repo}/\n${best.text}${elsewhere}`);
}

export async function executePackAction(ctx, targetArgs, opts) {
    const dir = ctx.queryRoot("."), root = resolve(ctx.cwd, dir), globalDir = ctx.getGlobalDir();
    const posTarget = Array.isArray(targetArgs) ? targetArgs.filter(Boolean).join(" ") : String(targetArgs || "");
    const targetOrQuery = opts.forEdit || opts.forBug || opts.query || posTarget;
    if (!targetOrQuery) {
        ctx.errLine("✗ pack: specify a target (<file:sym>, <file:Lx-Ly>, --for-edit, --for-bug, or --query)");
        ctx.exit(1);
        return;
    }
    const mode = opts.forEdit ? "edit" : (opts.forBug ? "bug" : (opts.query ? "query" : "auto"));
    await ctx.refreshBefore(dir, opts, { bounded: true });
    const budgetBytes = parseNonNegIntOption(opts.budget ?? opts.maxBytes, "--budget", ctx, 512) ?? 6000;
    const { compileTaskPack, formatTaskPack } = await import("../../graph/pack.js");
    const wsCtx = await loadWorkspaceTarget(root, globalDir);
    if (wsCtx) {
        if (wsCtx.repos.length === 0) {
            ctx.errLine(`✗ no built graphs found in workspace ${root} — run \`plexer build\` first`);
            ctx.exit(1);
            return;
        }
        const normTarget = stripLeadingDotSlash(targetOrQuery);
        const mm = wsCtx.matchRepoLabelPrefix(normTarget, wsCtx.missing);
        if (mm?.rest) {
            ctx.errLine(`✗ workspace repo "${mm.label}" is not built — run \`plexer build\` in ${mm.label}/`);
            ctx.exit(1);
            return;
        }
        const dm = wsCtx.matchRepoLabelPrefix(normTarget, wsCtx.repos.map((r) => r.label));
        const dr = dm?.rest ? wsCtx.repos.find((r) => r.label === dm.label) : null;
        if (dr) {
            const pack = compileTaskPack(dr.dir, dm.rest, { mode, budgetBytes, contextDir: undefined, json: Boolean(opts.json) });
            const out = { repo: dr.label, ...pack };
            if (opts.json) { ctx.outLine(JSON.stringify(out, null, 2)); return; }
            ctx.outLine(formatTaskPack(pack, { maxBytes: budgetBytes }));
            return;
        }
        const matched = [];
        for (const r of wsCtx.repos) {
            const pack = compileTaskPack(r.dir, targetOrQuery, { mode, budgetBytes, contextDir: undefined, json: Boolean(opts.json) });
            if (pack.targets?.length > 0) matched.push({ label: r.label, pack });
        }
        const exactOnly = matched.filter((m) => m.pack.resolution && m.pack.resolution.startsWith("exact_"));
        const chosen = exactOnly.length > 0 ? exactOnly : matched;
        if (chosen.length === 0) {
            const emptyPack = {
                workspace: true, mode, query: targetOrQuery, resolution: "empty", budgetBytes,
                targets: [], contracts: [], callers: [], callees: [], coupledTests: [], recentHistory: [], linkedArtifacts: [],
                note: `no matching targets across ${wsCtx.repos.length} workspace repo(s)`,
            };
            if (opts.json) { ctx.outLine(JSON.stringify(emptyPack, null, 2)); return; }
            ctx.outLine(formatTaskPack(emptyPack, { maxBytes: budgetBytes }));
            return;
        }
        if (chosen.length === 1) {
            const out = { repo: chosen[0].label, ...chosen[0].pack };
            if (opts.json) { ctx.outLine(JSON.stringify(out, null, 2)); return; }
            ctx.outLine(formatTaskPack(chosen[0].pack, { maxBytes: budgetBytes }));
            return;
        }
        if (opts.json) {
            ctx.outLine(JSON.stringify({ workspace: true, query: targetOrQuery, repos: chosen.map((m) => ({ repo: m.label, ...m.pack })) }, null, 2));
            return;
        }
        const perRepoBudget = Math.max(512, Math.floor(budgetBytes / chosen.length));
        ctx.outLine(chosen.map((m) => `## ${m.label}/\n${formatTaskPack(m.pack, { maxBytes: perRepoBudget }).trimEnd()}`).join("\n\n"));
        return;
    }
    const pack = compileTaskPack(root, targetOrQuery, { mode, budgetBytes, contextDir: globalDir, json: Boolean(opts.json) });
    if (opts.json) { ctx.outLine(JSON.stringify(pack, null, 2)); return; }
    ctx.outLine(formatTaskPack(pack, { maxBytes: budgetBytes }));
}

export async function executeDiagAction(ctx, fileArg, opts) {
    const dir = ctx.queryRoot("."), root = resolve(ctx.cwd, dir), globalDir = ctx.getGlobalDir();
    const timeoutMs = parseNonNegIntOption(opts.timeout, "--timeout", ctx, 500) ?? 15_000;
    const maxItems = parseNonNegIntOption(opts.maxItems, "--max-items", ctx, 1) ?? 25;
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 256) ?? 4000;
    const preferLsp = opts.lsp !== false;
    const [{ createLspPool }, { formatDiagnostics }] = await Promise.all([
        import("../../lsp/pool.js"), import("../../lsp/format.js"),
    ]);
    const sharedPool = ctx.io?.lspPool ?? null;
    const pool = sharedPool ?? createLspPool({ maxServers: 2, idleMs: 60_000 });
    try {
        const wsCtx = await loadWorkspaceTarget(root, globalDir);
        if (wsCtx) {
            const children = (wsCtx.ws.children ?? []).map((label) => ({ label, dir: resolve(root, label) }));
            const labels = children.map((c) => c.label);
            let normFile = fileArg ? stripLeadingDotSlash(isAbsolute(fileArg) ? relative(root, fileArg) : fileArg) : "";
            const dm = normFile ? wsCtx.matchRepoLabelPrefix(normFile, labels) : null;
            if (dm) {
                const dr = children.find((c) => c.label === dm.label);
                const res = await pool.runDiagnostics(dr.dir, { file: dm.rest || null, preferLsp, timeoutMs });
                const out = { repo: dr.label, ...res };
                if (opts.json) ctx.outLine(JSON.stringify(out, null, 2));
                else ctx.outLine(formatDiagnostics(res, { maxItems, maxBytes }));
                if ((res?.diagnostics ?? []).some((d) => d.severity === "error")) ctx.exit(1);
                return;
            }
            const targetChildren = fileArg
                ? children.filter((c) => {
                    if (isAbsolute(fileArg)) {
                        const absTarget = resolve(fileArg);
                        const rel = relative(c.dir, absTarget);
                        return Boolean(!isOutsideRelativePath(rel) && existsSync(absTarget));
                    }
                    return existsSync(resolve(c.dir, fileArg));
                })
                : children;
            if (fileArg && targetChildren.length === 0) {
                const errMsg = `file "${fileArg}" not found in workspace repos (${labels.join(", ")})`;
                if (opts.json) ctx.outLine(JSON.stringify({ workspace: true, ok: false, error: errMsg, repos: [] }, null, 2));
                else ctx.errLine(`✗ diag: ${errMsg}`);
                ctx.exit(1);
                return;
            }
            const results = [];
            let hasErrors = false;
            for (const c of targetChildren) {
                const scopedFile = fileArg ? (isAbsolute(fileArg) ? relative(c.dir, resolve(fileArg)) : fileArg) : null;
                const res = await pool.runDiagnostics(c.dir, { file: scopedFile, preferLsp, timeoutMs });
                if ((res?.diagnostics ?? []).some((d) => d.severity === "error")) hasErrors = true;
                results.push({ repo: c.label, ...res });
            }
            if (opts.json) {
                ctx.outLine(JSON.stringify({ workspace: true, repos: results }, null, 2));
            } else {
                const perRepoBytes = Math.max(512, Math.floor(maxBytes / Math.max(1, results.length)));
                ctx.outLine(results.map((r) => `## ${r.repo}/\n${formatDiagnostics(r, { maxItems, maxBytes: perRepoBytes }).trimEnd()}`).join("\n\n"));
            }
            if (hasErrors) ctx.exit(1);
            return;
        }
        const res = await pool.runDiagnostics(root, { file: fileArg || null, preferLsp, timeoutMs });
        if (opts.json) { ctx.outLine(JSON.stringify(res, null, 2)); }
        else { ctx.outLine(formatDiagnostics(res, { maxItems, maxBytes })); }
        const errorCount = (res?.diagnostics ?? []).filter((d) => d.severity === "error").length;
        if (errorCount > 0) ctx.exit(1);
    } finally {
        if (!sharedPool) await pool.shutdownAll();
    }
}

export async function executeTraceAction(ctx, targetArg, opts) {
    const target = String(targetArg || "").trim();
    if (!target) {
        ctx.errLine("✗ trace: specify a target (<symbol> or <file:sym>)");
        ctx.exit(1);
        return;
    }
    const dir = ctx.queryRoot("."), root = resolve(ctx.cwd, dir), globalDir = ctx.getGlobalDir();
    const direction = opts.up && !opts.down ? "up" : (opts.down && !opts.up ? "down" : "both");
    const depth = parseNonNegIntOption(opts.depth, "--depth", ctx, 1) ?? 4;
    const maxPaths = parseNonNegIntOption(opts.maxPaths ?? opts.limit, "--max-paths", ctx, 1) ?? 8;
    await ctx.refreshBefore(dir, opts, { bounded: true });
    const [{ loadGraphCached }, { contextDirFor }, { traceExecutionFlow, formatTraceText }] = await Promise.all([
        import("../../context/graph-store.js"),
        import("../../context/node-file.js"),
        import("../../graph/trace.js"),
    ]);
    const wsCtx = await loadWorkspaceTarget(root, globalDir);
    if (wsCtx) {
        if (wsCtx.repos.length === 0) {
            ctx.errLine(`✗ no built graphs found in workspace ${root} — run \`plexer build\` first`);
            ctx.exit(1);
            return;
        }
        const normTarget = stripLeadingDotSlash(target);
        const mm = wsCtx.matchRepoLabelPrefix(normTarget, wsCtx.missing);
        if (mm?.rest) {
            ctx.errLine(`✗ workspace repo "${mm.label}" is not built — run \`plexer build\` in ${mm.label}/`);
            ctx.exit(1);
            return;
        }
        const dm = wsCtx.matchRepoLabelPrefix(normTarget, wsCtx.repos.map((r) => r.label));
        const dr = dm?.rest ? wsCtx.repos.find((r) => r.label === dm.label) : null;
        if (dr) {
            const g = loadGraphCached(contextDirFor(dr.dir));
            if (!g) { ctx.errLine(`✗ no graph found for workspace repo "${dr.label}"`); ctx.exit(1); return; }
            const res = traceExecutionFlow(g, dm.rest, { direction, depth, maxPaths });
            const out = { repo: dr.label, ...res };
            if (opts.json) { ctx.outLine(JSON.stringify(out, null, 2)); if (!res.ok) ctx.exit(1); return; }
            ctx.outLine(formatTraceText(res));
            if (!res.ok) ctx.exit(1);
            return;
        }
        const matched = [];
        for (const r of wsCtx.repos) {
            const g = loadGraphCached(contextDirFor(r.dir));
            if (!g) continue;
            const res = traceExecutionFlow(g, target, { direction, depth, maxPaths });
            if (res.ok) matched.push({ label: r.label, res });
        }
        if (matched.length === 0) {
            const fail = { ok: false, workspace: true, query: target, direction, depth, matches: [], error: `Target "${target}" not found in any workspace repo.` };
            if (opts.json) ctx.outLine(JSON.stringify(fail, null, 2));
            else ctx.outLine(formatTraceText(fail));
            ctx.exit(1);
            return;
        }
        if (opts.json) {
            const out = matched.length === 1
                ? { repo: matched[0].label, ...matched[0].res }
                : { ok: true, workspace: true, query: target, direction, depth, matches: matched.flatMap((m) => m.res.matches.map((x) => ({ repo: m.label, ...x }))) };
            ctx.outLine(JSON.stringify(out, null, 2));
            return;
        }
        ctx.outLine(matched.length === 1
            ? formatTraceText(matched[0].res)
            : matched.map((m) => `## ${m.label}/\n${formatTraceText(m.res)}`).join("\n\n"));
        return;
    }
    const contextDir = contextDirFor(root, globalDir);
    const graph = loadGraphCached(contextDir);
    if (!graph) {
        ctx.errLine(`✗ no graph found at ${contextDir} — run \`plexer build\` first`);
        ctx.exit(1);
        return;
    }
    const res = traceExecutionFlow(graph, target, { direction, depth, maxPaths });
    if (opts.json) {
        ctx.outLine(JSON.stringify(res, null, 2));
        if (!res.ok) ctx.exit(1);
        return;
    }
    ctx.outLine(formatTraceText(res));
    if (!res.ok) ctx.exit(1);
}
