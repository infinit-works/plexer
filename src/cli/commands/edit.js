/**
 * `patch`, `rename`, and `move` CLI command handlers (`src/cli/commands/edit.js`).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { contextDirFor } from "../../context/node-file.js";
import { formatImpactTestResult } from "../../test-runner/impact-test.js";
import { tryStatSync } from "../../util/fs.js";
import { isSensitivePath, plural } from "../../util/spans.js";
import { invalidateSessionFilesAfterEdit, parseNonNegIntOption } from "./context.js";

const MAX_CLI_INPUT_BYTES = 4 * 1024 * 1024;

function readBoundedCliInputFile(cwd, fileArg, label) {
    const abs = resolve(cwd, fileArg);
    if (isSensitivePath(fileArg) || isSensitivePath(abs)) {
        throw new Error(`${label} refuses sensitive path: ${fileArg}`);
    }
    const st = tryStatSync(abs);
    if (!st) throw new Error(`${label} file not found: ${fileArg}`);
    if (!st.isFile()) throw new Error(`${label} must be a regular file: ${fileArg}`);
    if (st.size > MAX_CLI_INPUT_BYTES) {
        throw new Error(`${label} exceeds ${MAX_CLI_INPUT_BYTES} byte limit: ${fileArg}`);
    }
    return readFileSync(abs, "utf8");
}

function emitEditResult(ctx, opts, res, okText) {
    if (opts.json) {
        ctx.outLine(JSON.stringify(res, null, 2));
        if (!res.ok) ctx.exit(1);
        return;
    }
    if (!res.ok) {
        ctx.errLine(`✗ ${res.error || "edit failed"}`);
        if (res.testResult) {
            const formattedTest = res.testResult.formatted ?? formatImpactTestResult(res.testResult);
            if (formattedTest) ctx.outLine(formattedTest);
        }
        ctx.exit(1);
        return;
    }
    ctx.outLine(okText);
}

function formatPatchLspLine(diags) {
    if (!Array.isArray(diags) || diags.length === 0) return "";
    const top = diags.slice(0, 3).map((d) => {
        const loc = `${d.file || "file"}:L${d.line || 1}`;
        const code = d.code ? `[${d.code}] ` : "";
        const msg = String(d.message || "")
            .replace(/\s+/g, " ")
            .trim();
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

function readBatchPatchJson(ctx, opts) {
    const spec = typeof opts.batch === "string" ? opts.batch.trim() : "";
    if (!spec || spec === "-") {
        return ctx.io.stdinText ?? (!process.stdin.isTTY ? readFileSync(0, "utf8") : "");
    }
    if (spec.startsWith("@") && spec.length > 1) {
        return readBoundedCliInputFile(ctx.cwd, spec.slice(1), "--batch");
    }
    if (!spec.startsWith("[") && !spec.startsWith("{") && /\.json$/i.test(spec)) {
        return readBoundedCliInputFile(ctx.cwd, spec, "--batch");
    }
    return spec;
}

async function executeBatchPatchAction(ctx, rootDir, commonOpts, opts, applyMultiFilePatch) {
    let raw;
    try {
        raw = readBatchPatchJson(ctx, opts);
    } catch (err) {
        emitEditResult(
            ctx,
            opts,
            { ok: false, error: `failed to read --batch input: ${err instanceof Error ? err.message : String(err)}` },
            "",
        );
        return;
    }
    let ops;
    try {
        ops = JSON.parse(String(raw || ""));
    } catch {
        emitEditResult(ctx, opts, { ok: false, error: "invalid --batch JSON: expected a JSON array of patch ops" }, "");
        return;
    }
    if (!Array.isArray(ops) || ops.length === 0) {
        emitEditResult(ctx, opts, { ok: false, error: "--batch requires a non-empty JSON array of patch ops" }, "");
        return;
    }
    const r = await applyMultiFilePatch(rootDir, ops, {
        ...commonOpts,
        test: Boolean(opts.test),
        rollbackOnFail: Boolean(opts.rollbackOnFail),
    });
    if (!r.dryRun && Array.isArray(r.files) && r.files.length)
        await invalidateSessionFilesAfterEdit(ctx, r.files.map((f) => f.file).filter(Boolean));
    const lspLine = formatPatchLspLine(r.lspDiagnostics);
    const formattedTest = r.testResult ? (r.testResult.formatted ?? formatImpactTestResult(r.testResult)) : "";
    const files = r.files ?? [];
    const diffLines =
        files.length > 4
            ? [
                  `files: ${files.map((f) => `${f.file} (-${f.linesRemoved ?? 0}/+${f.linesAdded ?? 0}L)`).join(", ")}`,
                  ...files
                      .slice(0, 2)
                      .map((f) => f.diff)
                      .filter(Boolean),
                  `… (${plural(files.length - 2, "more file diff")} omitted; pass --json for full diffs)`,
              ]
            : files.map((f) => f.diff).filter(Boolean);
    const okText = [
        `${r.dryRun ? "[dry-run] " : ""}patched ${plural(files.length, "file")} atomically`,
        ...diffLines,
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
    if (!target) {
        ctx.errLine("✗ patch requires <target> or --batch <json>");
        ctx.exit(1);
        return;
    }
    const isDelete =
        Boolean(opts.delete) ||
        String(opts.mode || "")
            .trim()
            .toLowerCase() === "delete";
    let body = opts.body;
    if (opts.bodyFile) {
        try {
            body = readBoundedCliInputFile(ctx.cwd, opts.bodyFile, "--body-file");
        } catch (err) {
            emitEditResult(ctx, opts, { ok: false, error: err instanceof Error ? err.message : String(err) }, "");
            return;
        }
    } else if (body === undefined && !isDelete) {
        if (ctx.io.stdinText !== null) body = ctx.io.stdinText;
        else if (!ctx.io.inBatch && !process.stdin.isTTY) body = readFileSync(0, "utf8");
        if (!body) {
            emitEditResult(
                ctx,
                opts,
                {
                    ok: false,
                    error: "patch needs the new source: --body, --body-file or stdin. --delete removes the code.",
                },
                "",
            );
            return;
        }
    }
    const opFlags = {
        mode: opts.mode,
        insertBefore: Boolean(opts.insertBefore),
        insertAfter: Boolean(opts.insertAfter),
        delete: Boolean(opts.delete),
    };
    if (opts.test || opts.rollbackOnFail) {
        const r = await applyMultiFilePatch(rootDir, [{ target, body, ...opFlags }], {
            ...commonOpts,
            test: Boolean(opts.test),
            rollbackOnFail: Boolean(opts.rollbackOnFail),
        });
        if (!r.dryRun && Array.isArray(r.files) && r.files.length)
            await invalidateSessionFilesAfterEdit(ctx, r.files.map((f) => f.file).filter(Boolean));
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
        contextDir: ctx.getGlobalDir(),
        in: opts.in,
        dryRun: Boolean(opts.dryRun),
        noRefresh: opts.refresh === false,
        lspPool: ctx.io?.lspPool,
        lsp: opts.lsp,
        test: Boolean(opts.test),
        rollbackOnFail: Boolean(opts.rollbackOnFail),
    });
    if (r.files?.length && !r.dryRun)
        await invalidateSessionFilesAfterEdit(ctx, r.files.map((f) => f.file).filter(Boolean));
    const formattedTest = r.testResult ? (r.testResult.formatted ?? formatImpactTestResult(r.testResult)) : "";
    const parts = [r.summary];
    if (r.refreshWarning) parts.push(`⚠ graph refresh warning: ${r.refreshWarning}`);
    if (formattedTest) parts.push("", formattedTest);
    emitEditResult(ctx, opts, r, parts.filter((p) => p !== undefined && p !== null).join("\n"));
}

function collectWarmMoveGrammarPaths(graph, srcArg) {
    const normSrc = String(srcArg ?? "")
        .replace(/\\/g, "/")
        .replace(/^\.\//, "")
        .replace(/\/+$/, "");
    const movedIds = new Set();
    const byId = graph._byId ?? new Map((graph.nodes ?? []).map((n) => [n.id, n]));
    const paths = new Set();
    for (const n of graph.nodes ?? []) {
        if (!n?.path) continue;
        if (n.path === normSrc || n.path.startsWith(`${normSrc}/`)) {
            movedIds.add(n.id);
            paths.add(n.path);
        }
    }
    for (const e of graph.edges ?? []) {
        if (movedIds.has(e.target)) {
            const srcNode = byId.get(e.source);
            if (srcNode?.path) paths.add(srcNode.path);
        }
    }
    return paths.size > 0
        ? [...paths]
        : (graph.nodes ?? [])
              .filter((n) => n.kind === "file" && n.path)
              .slice(0, 64)
              .map((n) => n.path);
}

export async function executeMoveAction(ctx, srcArg, dstArg, opts) {
    const dir = ctx.queryRoot("."),
        root = resolve(ctx.cwd, dir),
        globalDir = ctx.getGlobalDir();
    await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: [srcArg] });
    const [{ loadGraphCached }, { moveFileOrDir }, { warmGrammars }] = await Promise.all([
        import("../../context/graph-store.js"),
        import("../../edit/move.js"),
        import("../../graph/grammars.js"),
    ]);
    const contextDir = contextDirFor(root, globalDir);
    const graph = loadGraphCached(contextDir);
    if (!graph?.nodes?.length) {
        ctx.errLine(`✗ no graph found at ${contextDir} — run \`plexer build\` first`);
        ctx.exit(1);
        return;
    }
    await warmGrammars(collectWarmMoveGrammarPaths(graph, srcArg));
    let res;
    try {
        res = moveFileOrDir(root, graph, srcArg, dstArg, {
            dryRun: Boolean(opts.dryRun),
            contextDir: globalDir,
            rebuildGraph: opts.refresh !== false,
        });
    } catch (err) {
        let error = err instanceof Error ? err.message : String(err);
        const rollbackErrors =
            Array.isArray(err?.rollbackErrors) && err.rollbackErrors.length > 0 ? err.rollbackErrors : undefined;
        if (rollbackErrors && !error.includes("rollback errors:")) {
            error = `${error} (rollback errors: ${rollbackErrors.join("; ")})`;
        }
        return emitEditResult(ctx, opts, { ok: false, error, ...(rollbackErrors ? { rollbackErrors } : {}) }, "");
    }
    if (res._rebuildPromise) await res._rebuildPromise;
    const movedFiles = Array.isArray(res.moved_files) && res.moved_files.length ? res.moved_files : [res.to];
    if (!res.dry_run)
        await invalidateSessionFilesAfterEdit(ctx, [res.from, ...movedFiles, ...(res.updated_importers ?? [])]);
    let testResult = null;
    if (opts.test && !res.dry_run) {
        const { runImpactTests } = await import("../../test-runner/impact-test.js");
        testResult = await runImpactTests(root, {
            contextDir: globalDir,
            targets: [...movedFiles, ...(res.updated_importers ?? [])],
        });
        res.testResult = testResult;
    }
    const artSuffix = res.updated_artifacts?.length ? `, ${plural(res.updated_artifacts.length, "artifact")}` : "";
    const importers = res.updated_importers ?? [];
    const shownImporters = importers.slice(0, 10).join(", ");
    const extraImporters = importers.length > 10 ? ` (+${importers.length - 10} more; --json for all)` : "";
    const impList = importers.length ? `\n  updated: ${shownImporters}${extraImporters}` : "";
    const warnLine = res.refreshWarning ? `\n⚠ graph refresh warning: ${res.refreshWarning}` : "";
    const formattedTest = testResult ? `\n\n${testResult.formatted ?? formatImpactTestResult(testResult)}` : "";
    const testsFailed = Boolean(testResult && !testResult.ok && !testResult.skipped);
    const summaryText = `${res.dry_run ? "[dry-run] " : ""}moved ${res.from} -> ${res.to} (${plural(res.files_moved, "file")}, ${plural(importers.length, "file")} rewritten${artSuffix})${impList}${warnLine}`;
    if (testsFailed) {
        if (!opts.json) ctx.outLine(summaryText);
        emitEditResult(
            ctx,
            opts,
            { ok: false, testsFailed: true, error: "Move applied, but coupled tests failed.", ...res },
            "",
        );
        return;
    }
    emitEditResult(ctx, opts, { ok: true, ...res }, `${summaryText}${formattedTest}`);
}

export async function executeRefactorAction(ctx, op, targetArg, extraArg, opts) {
    const dir = ctx.queryRoot("."),
        root = resolve(ctx.cwd, dir),
        globalDir = ctx.getGlobalDir();
    await ctx.refreshBefore(dir, opts, { bounded: true });
    const { runStructuralRefactor, formatRefactorResult } = await import("../../edit/refactor.js");
    const args = [targetArg, extraArg].filter((v) => v !== undefined && v !== null && v !== "");
    const apply = Boolean(opts.apply) && !opts.dryRun;
    const passRepeatable = (v) => (Array.isArray(v) ? (v.length ? v : undefined) : v);
    const timeoutMs = parseNonNegIntOption(opts.timeoutMs, "--timeout-ms", ctx, 1);
    if (opts.timeoutMs !== undefined && timeoutMs === undefined) return;
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 128);
    if (opts.maxBytes !== undefined && maxBytes === undefined) return;
    const maxIterations = parseNonNegIntOption(opts.maxIterations, "--max-iterations", ctx, 1);
    if (opts.maxIterations !== undefined && maxIterations === undefined) return;
    const res = await runStructuralRefactor(root, op, args, {
        contextDir: globalDir,
        apply,
        test: Boolean(opts.test),
        strict: Boolean(opts.strict),
        testAll: Boolean(opts.testAll),
        rollbackOnFail: Boolean(opts.rollbackOnFail),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        overwrite: Boolean(opts.overwrite),
        ...(maxIterations !== undefined ? { maxIterations } : {}),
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
        const opKey = String(op || "")
            .trim()
            .toLowerCase();
        const opHints = {
            "change-signature":
                "plexer refactor change-signature <file:symbol|symbol> --add-param 'p = v' --pass-arg 'v' [--remove-param p] [--reorder b,a] [--rename-param old:new] --apply",
            "split-file": "plexer refactor split-file <file> [dst] --symbols a,b [--to <dst>] [--by-cluster] --apply",
            "prune-dead": "plexer refactor prune-dead [--in <dir>] --apply",
            extract: "plexer refactor extract <file:Lx-Ly> <newName> --apply",
        };
        const hint = opHints[opKey] || "plexer refactor <change-signature|extract|prune-dead|split-file> ... --apply";
        ctx.errLine(`✗ ${res.error}\n  hint: ${hint}`);
        ctx.exit(1);
        return;
    }
    const text = formatRefactorResult(res);
    const withDryRunNote =
        res.ok && res.dryRun && !text.endsWith("nothing to remove")
            ? `${text}\n  (nothing written yet: add --apply)`
            : text;
    emitEditResult(ctx, opts, res, withDryRunNote);
}
