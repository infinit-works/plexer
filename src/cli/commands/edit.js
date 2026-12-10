/**
 * `patch`, `rename`, and `move` CLI command handlers (`src/cli/commands/edit.js`).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { contextDirFor } from "../../context/node-file.js";
import { formatImpactTestResult } from "../../test-runner/impact-test.js";
import { invalidateSessionFilesAfterEdit } from "./context.js";

function emitEditResult(ctx, opts, res, okText) {
    if (opts.json) { ctx.outLine(JSON.stringify(res, null, 2)); if (!res.ok) ctx.exit(1); return; }
    if (!res.ok) { ctx.errLine(`✗ ${res.error}`); ctx.exit(1); return; }
    ctx.outLine(okText);
}

function formatPatchLspLine(diags) {
    if (!Array.isArray(diags) || diags.length === 0) return "";
    const top = diags.slice(0, 3).map((d) => {
        const loc = `${d.file || "file"}:L${d.line || 1}`;
        const code = d.code ? `[${d.code}] ` : "";
        const msg = String(d.message || "").replace(/\s+/g, " ").trim();
        return `${loc} ${code}${msg}`;
    });
    const extra = diags.length > 3 ? ` (+${diags.length - 3} more)` : "";
    return `[plexer lsp] ${top.join("; ")}${extra}`;
}

function buildPatchLspOpts(ctx, opts) {
    return {
        contextDir: ctx.getGlobalDir(),
        dryRun: Boolean(opts.dryRun),
        noRefresh: opts.refresh === false,
        lspPool: ctx.io?.lspPool,
        lsp: Boolean(opts.lsp),
        strictLsp: Boolean(opts.strictLsp),
    };
}

async function executeBatchPatchAction(ctx, rootDir, commonOpts, opts, applyMultiFilePatch) {
    const raw = opts.batch || (ctx.io.stdinText ?? (!process.stdin.isTTY ? readFileSync(0, "utf8") : ""));
    let ops;
    try { ops = JSON.parse(String(raw || "")); }
    catch (err) { ctx.errLine(`✗ invalid --batch JSON: ${err instanceof Error ? err.message : String(err)}`); ctx.exit(1); return; }
    if (!Array.isArray(ops) || ops.length === 0) { ctx.errLine("✗ --batch requires a non-empty JSON array of patch ops"); ctx.exit(1); return; }
    const r = await applyMultiFilePatch(rootDir, ops, {
        ...commonOpts, test: Boolean(opts.test), rollbackOnFail: Boolean(opts.rollbackOnFail),
    });
    if (!r.dryRun && Array.isArray(r.files) && r.files.length) await invalidateSessionFilesAfterEdit(ctx, r.files.map((f) => f.file).filter(Boolean));
    const lspLine = formatPatchLspLine(r.lspDiagnostics);
    const formattedTest = r.testResult ? (r.testResult.formatted ?? formatImpactTestResult(r.testResult)) : "";
    const okText = [
        `${r.dryRun ? "[dry-run] " : ""}patched ${r.files?.length ?? 0} file(s) atomically`,
        ...(r.files ?? []).map((f) => f.diff).filter(Boolean),
        ...(formattedTest ? ["", formattedTest] : []),
        ...(lspLine ? [lspLine] : []),
    ].join("\n");
    emitEditResult(ctx, opts, r, okText);
}

export async function executePatchAction(ctx, target, opts) {
    const { applyPlexerPatch, applyMultiFilePatch } = await import("../../edit/patch.js");
    const rootDir = ctx.queryRoot(".");
    const commonOpts = buildPatchLspOpts(ctx, opts);
    const isMulti = Boolean(opts.batch || opts.stdin || (!target && !process.stdin.isTTY));
    if (isMulti) {
        await executeBatchPatchAction(ctx, rootDir, commonOpts, opts, applyMultiFilePatch);
        return;
    }
    if (!target) { ctx.errLine("✗ patch requires <target> or --batch <json>"); ctx.exit(1); return; }
    const isDelete = Boolean(opts.delete) || String(opts.mode || "").trim().toLowerCase() === "delete";
    let body = opts.body;
    if (opts.bodyFile) body = readFileSync(resolve(ctx.cwd, opts.bodyFile), "utf8");
    else if (body === undefined && !isDelete && !process.stdin.isTTY) body = readFileSync(0, "utf8");
    const opFlags = {
        mode: opts.mode,
        insertBefore: Boolean(opts.insertBefore),
        insertAfter: Boolean(opts.insertAfter),
        delete: Boolean(opts.delete),
    };
    if (opts.test || opts.rollbackOnFail) {
        const r = await applyMultiFilePatch(rootDir, [{ target, body, ...opFlags }], {
            ...commonOpts, test: Boolean(opts.test), rollbackOnFail: Boolean(opts.rollbackOnFail),
        });
        if (!r.dryRun && Array.isArray(r.files) && r.files.length) await invalidateSessionFilesAfterEdit(ctx, r.files.map((f) => f.file).filter(Boolean));
        const f0 = r.files?.[0];
        const lspLine = formatPatchLspLine(r.lspDiagnostics);
        const formattedTest = r.testResult ? (r.testResult.formatted ?? formatImpactTestResult(r.testResult)) : "";
        const okText = [
            `${r.dryRun ? "[dry-run] " : ""}patched ${f0?.file ?? target}`,
            ...(f0?.diff ? [f0.diff] : []),
            ...(formattedTest ? ["", formattedTest] : []),
            ...(lspLine ? [lspLine] : []),
        ].join("\n");
        emitEditResult(ctx, opts, r, okText);
        return;
    }
    const r = await applyPlexerPatch(rootDir, target, { ...commonOpts, body, ...opFlags });
    if (r.ok && !r.dryRun && r.file) await invalidateSessionFilesAfterEdit(ctx, [r.file]);
    const lspLine = formatPatchLspLine(r.lspDiagnostics);
    const baseText = `${r.dryRun ? "[dry-run] " : ""}patched ${r.file} (${r.oldSpan}, -${r.linesRemoved}/+${r.linesAdded}L)\n${r.diff}`;
    emitEditResult(ctx, opts, r, lspLine ? `${baseText}\n${lspLine}` : baseText);
}

export async function executeRenameAction(ctx, oldName, newName, opts) {
    const { applyPlexerRename } = await import("../../edit/rename.js");
    const dir = ctx.queryRoot(".");
    await ctx.refreshBefore(dir, opts, { bounded: true });
    const r = await applyPlexerRename(dir, oldName, newName, {
        contextDir: ctx.getGlobalDir(), in: opts.in, dryRun: Boolean(opts.dryRun), noRefresh: opts.refresh === false,
        lspPool: ctx.io?.lspPool, lsp: opts.lsp,
    });
    if (r.ok && !r.dryRun && Array.isArray(r.files)) await invalidateSessionFilesAfterEdit(ctx, r.files.map((f) => f.file).filter(Boolean));
    emitEditResult(ctx, opts, r, r.summary);
}

export async function executeMoveAction(ctx, srcArg, dstArg, opts) {
    const dir = ctx.queryRoot("."), root = resolve(ctx.cwd, dir), globalDir = ctx.getGlobalDir();
    await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: [srcArg] });
    const [{ loadGraphCached }, { moveFileOrDir, warmMoveGrammars }] = await Promise.all([
        import("../../context/graph-store.js"), import("../../edit/move.js"),
    ]);
    const contextDir = contextDirFor(root, globalDir);
    const graph = loadGraphCached(contextDir);
    if (!graph?.nodes?.length) { ctx.errLine(`✗ no graph found at ${contextDir} — run \`plexer build\` first`); ctx.exit(1); return; }
    await warmMoveGrammars(graph.nodes.filter((n) => n.kind === "file" && n.path).map((n) => n.path));
    let res;
    try {
        res = moveFileOrDir(root, graph, srcArg, dstArg, { dryRun: Boolean(opts.dryRun), contextDir: globalDir, rebuildGraph: opts.refresh !== false });
    } catch (err) {
        return emitEditResult(ctx, opts, { ok: false, error: err instanceof Error ? err.message : String(err) }, "");
    }
    if (res._rebuildPromise) await res._rebuildPromise;
    if (!res.dry_run) await invalidateSessionFilesAfterEdit(ctx, [res.from, res.to, ...(res.updated_importers ?? [])]);
    const artSuffix = res.updated_artifacts?.length ? `, ${res.updated_artifacts.length} artifact(s)` : "";
    const impList = res.updated_importers?.length ? `\n  updated: ${res.updated_importers.join(", ")}` : "";
    emitEditResult(ctx, opts, { ok: true, ...res }, `${res.dry_run ? "[dry-run] " : ""}moved ${res.from} -> ${res.to} (${res.files_moved} file(s), ${res.updated_importers.length} file(s) rewritten${artSuffix})${impList}`);
}

export async function executeRefactorAction(ctx, op, targetArg, extraArg, opts) {
    const dir = ctx.queryRoot("."), root = resolve(ctx.cwd, dir), globalDir = ctx.getGlobalDir();
    await ctx.refreshBefore(dir, opts, { bounded: true });
    const { runStructuralRefactor, formatRefactorResult } = await import("../../edit/refactor.js");
    const args = [targetArg, extraArg].filter((v) => v !== undefined && v !== null && v !== "");
    const apply = Boolean(opts.apply) && !opts.dryRun;
    const passRepeatable = (v) => (Array.isArray(v) ? (v.length ? v : undefined) : v);
    const res = await runStructuralRefactor(root, op, args, {
        contextDir: globalDir,
        apply,
        test: Boolean(opts.test),
        strict: Boolean(opts.strict),
        testAll: Boolean(opts.testAll),
        rollbackOnFail: Boolean(opts.rollbackOnFail),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: Number(opts.timeoutMs) } : {}),
        ...(opts.maxBytes !== undefined ? { maxBytes: Number(opts.maxBytes) } : {}),
        overwrite: Boolean(opts.overwrite),
        ...(opts.maxIterations !== undefined ? { maxIterations: Number(opts.maxIterations) } : {}),
        addParam: passRepeatable(opts.addParam),
        passArg: passRepeatable(opts.passArg),
        removeParam: passRepeatable(opts.removeParam),
        reorder: opts.reorder,
        renameParam: passRepeatable(opts.renameParam),
        symbols: opts.symbols,
        to: opts.to,
        byCluster: Boolean(opts.byCluster),
        in: opts.in,
        noRefresh: opts.refresh === false,
    });
    if (res.ok && res.applied && Array.isArray(res.plannedEdits) && res.plannedEdits.length) {
        await invalidateSessionFilesAfterEdit(ctx, res.plannedEdits.map((e) => e.file).filter(Boolean));
    }
    if (!res.ok && !opts.json) {
        const opKey = String(op || "").trim().toLowerCase();
        const opHints = {
            "change-signature": "plexer refactor change-signature <file:symbol|symbol> --add-param 'p = v' --pass-arg 'v' [--remove-param p] [--reorder b,a] [--rename-param old:new] --apply",
            "split-file": "plexer refactor split-file <file> [dst] --symbols a,b [--to <dst>] [--by-cluster] --apply",
            "prune-dead": "plexer refactor prune-dead [--in <dir>] --apply",
            "extract": "plexer refactor extract <file:Lx-Ly> <newName> --apply",
        };
        const hint = opHints[opKey] || "plexer refactor <change-signature|extract|prune-dead|split-file> ... --apply";
        ctx.errLine(`✗ ${res.error}\n  hint: ${hint}`);
        ctx.exit(1);
        return;
    }
    const text = formatRefactorResult(res);
    const withDryRunNote = res.ok && res.dryRun ? `${text}\n  (dry-run preview — re-run with --apply to write)` : text;
    emitEditResult(ctx, opts, res, withDryRunNote);
}
