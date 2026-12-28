/**
 * `diff` (AST-semantic git diff), `test` (graph-selected impact test runner)
 * and `diag` CLI handlers.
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

const stripLeadingDotSlash = (p) =>
    String(p || "")
        .replace(/\\/g, "/")
        .replace(/^\.\//, "")
        .replace(/^\/+/, "");

export async function executeDiffAction(ctx, dirArg, opts) {
    const dir = ctx.queryRoot(dirArg),
        root = resolve(ctx.cwd, dir),
        globalDir = ctx.getGlobalDir();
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
            ctx.outLine(
                JSON.stringify(
                    { workspace: true, repos: results, ...(wsCtx.missing.length ? { missing: wsCtx.missing } : {}) },
                    null,
                    2,
                ),
            );
            if (hasError) ctx.exit(1);
            return;
        }
        const perRepoBytes = Math.max(512, Math.floor(maxBytes / Math.max(1, results.length)));
        const sections = results.map(
            (r) =>
                `## ${r.repo}/\n${r.error ? `✗ ${r.error}` : formatSemanticDiff(r, { maxBytes: perRepoBytes }).trimEnd()}`,
        );
        ctx.outLine(sections.join("\n\n"));
        if (hasError) ctx.exit(1);
        return;
    }
    const res = await computeSemanticDiff(root, { base: opts.base, contextDir: globalDir, depth });
    if (opts.json) {
        ctx.outLine(JSON.stringify(res, null, 2));
        return;
    }
    ctx.outLine(formatSemanticDiff(res, { maxBytes }));
}

export async function executeTestAction(ctx, targetsArg, opts, extraArgs = []) {
    const targets = Array.isArray(targetsArg) ? targetsArg.filter(Boolean) : [];
    const runnerArgs = Array.isArray(extraArgs) ? extraArgs.filter(Boolean) : [];
    const dir = ctx.queryRoot("."),
        root = resolve(ctx.cwd, dir),
        globalDir = ctx.getGlobalDir();
    await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: targets });
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 256) ?? 6000;
    const timeoutMs = parseNonNegIntOption(opts.timeout, "--timeout", ctx, 1000) ?? 60_000;
    const commonTestOpts = {
        base: opts.base,
        runnerArgs,
        filter: opts.filter,
        grep: opts.grep,
        goRun: opts.goRun,
        testNamePattern: opts.testNamePattern,
        verbose: Boolean(opts.verbose),
        bail: Boolean(opts.bail),
        all: Boolean(opts.all),
        strict: Boolean(opts.strict),
        dryRun: Boolean(opts.dryRun),
        maxBytes,
        timeoutMs,
    };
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
        const selectedRepos =
            byRepo.size > 0 && unprefixed.length === 0 ? wsCtx.repos.filter((r) => byRepo.has(r.label)) : wsCtx.repos;
        const results = [];
        let exitCode = 0;
        for (const r of selectedRepos) {
            const repoTargets = [...(byRepo.get(r.label) ?? []), ...unprefixed];
            const res = await runImpactTests(r.dir, {
                ...commonTestOpts,
                targets: repoTargets,
                contextDir: undefined,
            });
            if (res.exitCode && !exitCode) exitCode = res.exitCode;
            results.push({ repo: r.label, ...res });
        }
        if (opts.json) {
            ctx.outLine(
                JSON.stringify(
                    {
                        workspace: true,
                        exitCode,
                        repos: results,
                        ...(wsCtx.missing.length ? { missing: wsCtx.missing } : {}),
                    },
                    null,
                    2,
                ),
            );
            if (exitCode) ctx.exit(exitCode);
            return;
        }
        ctx.outLine(results.map((r) => `## ${r.repo}/\n${formatImpactTestResult(r).trimEnd()}`).join("\n\n"));
        if (exitCode) ctx.exit(exitCode);
        return;
    }
    const res = await runImpactTests(root, {
        ...commonTestOpts,
        targets,
        contextDir: globalDir,
    });
    if (opts.json) {
        ctx.outLine(JSON.stringify(res, null, 2));
        if (res.exitCode) ctx.exit(res.exitCode);
        return;
    }
    ctx.outLine(formatImpactTestResult(res));
    if (res.exitCode) ctx.exit(res.exitCode);
}

export async function executeDiagAction(ctx, fileArg, opts) {
    const dir = ctx.queryRoot("."),
        root = resolve(ctx.cwd, dir),
        globalDir = ctx.getGlobalDir();
    const timeoutMs = parseNonNegIntOption(opts.timeout, "--timeout", ctx, 500) ?? 15_000;
    const maxItems = parseNonNegIntOption(opts.maxItems, "--max-items", ctx, 1) ?? 25;
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 256) ?? 4000;
    const preferLsp = opts.lsp !== false;
    const [{ createLspPool }, { formatDiagnostics }] = await Promise.all([
        import("../../lsp/pool.js"),
        import("../../lsp/format.js"),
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
                if (opts.json)
                    ctx.outLine(JSON.stringify({ workspace: true, ok: false, error: errMsg, repos: [] }, null, 2));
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
                ctx.outLine(
                    results
                        .map(
                            (r) =>
                                `## ${r.repo}/\n${formatDiagnostics(r, { maxItems, maxBytes: perRepoBytes }).trimEnd()}`,
                        )
                        .join("\n\n"),
                );
            }
            if (hasErrors) ctx.exit(1);
            return;
        }
        const res = await pool.runDiagnostics(root, { file: fileArg || null, preferLsp, timeoutMs });
        if (opts.json) {
            ctx.outLine(JSON.stringify(res, null, 2));
        } else {
            ctx.outLine(formatDiagnostics(res, { maxItems, maxBytes }));
        }
        const errorCount = (res?.diagnostics ?? []).filter((d) => d.severity === "error").length;
        if (errorCount > 0) ctx.exit(1);
    } finally {
        if (!sharedPool) await pool.shutdownAll();
    }
}
