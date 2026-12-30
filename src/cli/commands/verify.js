/**
 * `diff` (AST-semantic git diff), `test` (graph-selected impact test runner)
 * and `diag` CLI handlers.
 */
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { isOutsideRelativePath } from "../../util/spans.js";
import { capCliTextOutput } from "../argv.js";
import { loadSessionStoreHelpers, parseNonNegIntOption } from "./context.js";

function resolveVerifyTargetRoot(ctx, dirArg, opts) {
    const baseCwd = opts?.cwd ? resolve(ctx.cwd, opts.cwd) : ctx.cwd;
    const rawTarget = opts?.cwd ? (dirArg ? resolve(baseCwd, dirArg) : baseCwd) : dirArg;
    const dir = ctx.queryRoot(rawTarget);
    const root = resolve(ctx.cwd, dir);
    return { baseCwd, dir, root };
}

function mapTargetRelativeToRoot(target, baseCwd, root) {
    if (!target || baseCwd === root) return target;
    const sepIdx = target.indexOf("::");
    const rawPath = sepIdx >= 0 ? target.slice(0, sepIdx) : target;
    const suffix = sepIdx >= 0 ? target.slice(sepIdx) : "";
    if (!rawPath || isAbsolute(rawPath)) return target;
    if (existsSync(resolve(root, rawPath))) return target;
    const fromBase = resolve(baseCwd, rawPath);
    if (!existsSync(fromBase)) return target;
    const rel = relative(root, fromBase);
    return isOutsideRelativePath(rel) ? target : `${rel.replace(/\\/g, "/")}${suffix}`;
}

function emitVerifyText(ctx, text, maxLines, maxBytes) {
    ctx.outLine(maxLines !== undefined ? capCliTextOutput(text, { maxLines, maxBytes }) : text);
}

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
    const { dir, root } = resolveVerifyTargetRoot(ctx, dirArg, opts),
        globalDir = ctx.getGlobalDir();
    await ctx.refreshBefore(dir, opts, { bounded: true });
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 256) ?? 6000;
    const maxLines = parseNonNegIntOption(opts.maxLines, "--max-lines", ctx, 1);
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
        emitVerifyText(ctx, sections.join("\n\n"), maxLines, maxBytes);
        if (hasError) ctx.exit(1);
        return;
    }
    const res = await computeSemanticDiff(root, { base: opts.base, contextDir: globalDir, depth });
    if (opts.json) {
        ctx.outLine(JSON.stringify(res, null, 2));
        return;
    }
    emitVerifyText(ctx, formatSemanticDiff(res, { maxBytes }), maxLines, maxBytes);
}

async function readPromptEditedFiles(ctx, root) {
    const sessionId = ctx.getSessionId?.();
    if (!sessionId) return undefined;
    const { readEngineSession } = await loadSessionStoreHelpers(root);
    const st = readEngineSession(sessionId, { sessionCache: ctx.io?.sessionCache });
    return Array.isArray(st?.editedFilesInPrompt) && st.editedFilesInPrompt.length > 0
        ? st.editedFilesInPrompt
        : undefined;
}

export async function executeTestAction(ctx, targetsArg, opts, extraArgs = []) {
    const rawTargets = Array.isArray(targetsArg) ? targetsArg.filter(Boolean) : [];
    const runnerArgs = Array.isArray(extraArgs) ? extraArgs.filter(Boolean) : [];
    const { baseCwd, dir, root } = resolveVerifyTargetRoot(ctx, opts.cwd ? undefined : ".", opts),
        globalDir = ctx.getGlobalDir();
    const targets = rawTargets.map((t) => mapTargetRelativeToRoot(t, baseCwd, root));
    await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: targets });
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 256) ?? 6000;
    const maxLines = parseNonNegIntOption(opts.maxLines, "--max-lines", ctx, 1);
    const timeoutMs = parseNonNegIntOption(opts.timeout, "--timeout", ctx, 1000) ?? 60_000;
    const editedFilesInPrompt = await readPromptEditedFiles(ctx, root);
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
        ...(editedFilesInPrompt ? { editedFilesInPrompt } : {}),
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
        emitVerifyText(
            ctx,
            results.map((r) => `## ${r.repo}/\n${formatImpactTestResult(r).trimEnd()}`).join("\n\n"),
            maxLines,
            maxBytes,
        );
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
    emitVerifyText(ctx, formatImpactTestResult(res), maxLines, maxBytes);
    if (res.exitCode) ctx.exit(res.exitCode);
}

export async function executeDiagAction(ctx, fileArg, opts) {
    const { baseCwd, root } = resolveVerifyTargetRoot(ctx, opts.cwd ? undefined : ".", opts),
        globalDir = ctx.getGlobalDir();
    const mappedFileArg = fileArg ? mapTargetRelativeToRoot(fileArg, baseCwd, root) : fileArg;
    const timeoutMs = parseNonNegIntOption(opts.timeout, "--timeout", ctx, 500) ?? 15_000;
    const maxItems = parseNonNegIntOption(opts.maxItems, "--max-items", ctx, 1) ?? 25;
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 256) ?? 4000;
    const maxLines = parseNonNegIntOption(opts.maxLines, "--max-lines", ctx, 1);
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
            let normFile = mappedFileArg
                ? stripLeadingDotSlash(isAbsolute(mappedFileArg) ? relative(root, mappedFileArg) : mappedFileArg)
                : "";
            const dm = normFile ? wsCtx.matchRepoLabelPrefix(normFile, labels) : null;
            if (dm) {
                const dr = children.find((c) => c.label === dm.label);
                const res = await pool.runDiagnostics(dr.dir, { file: dm.rest || null, preferLsp, timeoutMs });
                const out = { repo: dr.label, ...res };
                if (opts.json) ctx.outLine(JSON.stringify(out, null, 2));
                else emitVerifyText(ctx, formatDiagnostics(res, { maxItems, maxBytes }), maxLines, maxBytes);
                if ((res?.diagnostics ?? []).some((d) => d.severity === "error")) ctx.exit(1);
                return;
            }
            const targetChildren = mappedFileArg
                ? children.filter((c) => {
                      if (isAbsolute(mappedFileArg)) {
                          const absTarget = resolve(mappedFileArg);
                          const rel = relative(c.dir, absTarget);
                          return Boolean(!isOutsideRelativePath(rel) && existsSync(absTarget));
                      }
                      return existsSync(resolve(c.dir, mappedFileArg));
                  })
                : children;
            if (mappedFileArg && targetChildren.length === 0) {
                const errMsg = `file "${mappedFileArg}" not found in workspace repos (${labels.join(", ")})`;
                if (opts.json)
                    ctx.outLine(JSON.stringify({ workspace: true, ok: false, error: errMsg, repos: [] }, null, 2));
                else ctx.errLine(`✗ diag: ${errMsg}`);
                ctx.exit(1);
                return;
            }
            const results = [];
            let hasErrors = false;
            for (const c of targetChildren) {
                const scopedFile = mappedFileArg
                    ? isAbsolute(mappedFileArg)
                        ? relative(c.dir, resolve(mappedFileArg))
                        : mappedFileArg
                    : null;
                const res = await pool.runDiagnostics(c.dir, { file: scopedFile, preferLsp, timeoutMs });
                if ((res?.diagnostics ?? []).some((d) => d.severity === "error")) hasErrors = true;
                results.push({ repo: c.label, ...res });
            }
            if (opts.json) {
                ctx.outLine(JSON.stringify({ workspace: true, repos: results }, null, 2));
            } else {
                const perRepoBytes = Math.max(512, Math.floor(maxBytes / Math.max(1, results.length)));
                emitVerifyText(
                    ctx,
                    results
                        .map(
                            (r) =>
                                `## ${r.repo}/\n${formatDiagnostics(r, { maxItems, maxBytes: perRepoBytes }).trimEnd()}`,
                        )
                        .join("\n\n"),
                    maxLines,
                    maxBytes,
                );
            }
            if (hasErrors) ctx.exit(1);
            return;
        }
        const res = await pool.runDiagnostics(root, { file: mappedFileArg || null, preferLsp, timeoutMs });
        if (opts.json) {
            ctx.outLine(JSON.stringify(res, null, 2));
        } else {
            emitVerifyText(ctx, formatDiagnostics(res, { maxItems, maxBytes }), maxLines, maxBytes);
        }
        const errorCount = (res?.diagnostics ?? []).filter((d) => d.severity === "error").length;
        if (errorCount > 0) ctx.exit(1);
    } finally {
        if (!sharedPool) await pool.shutdownAll();
    }
}
