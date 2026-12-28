/**
 * MCP edit (`plexer_edit`) and verification (`diff`, `diag`, `test`, `exec`) handlers.
 */
import { loadGraphCached } from "../context/graph-store.js";
import { contextDirFor } from "../util/paths.js";
import { plural } from "../util/spans.js";
import { capMcpBytes } from "./health-tool.js";

const NO_GRAPH = "no graph found — run `plexer build` first";
const MCP_HARD_MAX_BYTES = 8800;

const capText = (text, maxBytes = MCP_HARD_MAX_BYTES) => capMcpBytes(text, maxBytes);

const toCommaOrArray = (raw) => {
    const arr = Array.isArray(raw) ? raw : raw != null ? [raw] : [];
    return arr.flatMap((x) =>
        String(x ?? "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
    );
};

const lspSuffixFor = (r) =>
    r?.lspDiagnostics?.length ? `\n[plexer lsp] ${plural(r.lspDiagnostics.length, "new diagnostic")}` : "";

const positiveInt = (val, min, fallback) => {
    const n = Number(val);
    return Number.isInteger(n) && n >= min ? n : fallback;
};

export async function runDiffOnRepo(root, dirOverride, args = {}) {
    const { computeSemanticDiff, formatSemanticDiff } = await import("../blast/semantic-diff.js");
    const depth = positiveInt(args.depth, 1, 1);
    const maxBytes = positiveInt(args.max_bytes ?? args.maxBytes, 256, 6000);
    const base = typeof args.base === "string" && args.base.trim() ? args.base.trim() : undefined;
    const res = await computeSemanticDiff(root, { base, contextDir: dirOverride, depth });
    return { text: capText(formatSemanticDiff(res, { maxBytes })), isError: res?.ok === false };
}

export async function runDiagOnRepo(root, args = {}) {
    const [{ createLspPool }, { formatDiagnostics }] = await Promise.all([
        import("../lsp/pool.js"),
        import("../lsp/format.js"),
    ]);
    const rawTimeout = Number(args.timeout);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 500 ? rawTimeout : 15000;
    const maxItems = positiveInt(args.max_items ?? args.maxItems, 1, 25);
    const maxBytes = positiveInt(args.max_bytes ?? args.maxBytes, 256, 4000);
    const rawFile = typeof args.file === "string" ? args.file : typeof args.path === "string" ? args.path : "";
    const file = rawFile.trim() || null;
    const pool = createLspPool({ maxServers: 1, idleMs: 10_000 });
    try {
        const res = await pool.runDiagnostics(root, { file, preferLsp: args.lsp !== false, timeoutMs });
        const hasErrors = (res?.diagnostics ?? []).some((d) => d.severity === "error");
        return { text: capText(formatDiagnostics(res, { maxItems, maxBytes })), isError: hasErrors };
    } finally {
        await pool.shutdownAll();
    }
}

export async function runTestOnRepo(root, dirOverride, args = {}) {
    const { runImpactTests, formatImpactTestResult } = await import("../test-runner/impact-test.js");
    const targets = toCommaOrArray(args.targets ?? args.spans ?? args.file);
    const runnerArgs = Array.isArray(args.args)
        ? args.args.map(String)
        : toCommaOrArray(args.runner_args ?? args.runnerArgs);
    const maxBytes = positiveInt(args.max_bytes ?? args.maxBytes, 256, 6000);
    const timeoutMs = positiveInt(args.timeout, 1000, 60000);
    const res = await runImpactTests(root, {
        base: typeof args.base === "string" && args.base.trim() ? args.base.trim() : undefined,
        targets,
        runnerArgs,
        filter: typeof args.filter === "string" ? args.filter : undefined,
        grep: typeof args.grep === "string" ? args.grep : undefined,
        goRun: typeof args.run === "string" ? args.run : undefined,
        verbose: args.verbose === true,
        bail: args.bail === true,
        all: args.all === true,
        strict: args.strict === true,
        dryRun: args.dry_run === true || args.dryRun === true,
        contextDir: dirOverride,
        maxBytes,
        timeoutMs,
    });
    return { text: capText(formatImpactTestResult(res)), isError: !res.ok };
}

export async function runExecOnRepo(root, args = {}) {
    const { runExecCommand } = await import("../exec/run.js");
    const sh = args.cmd ?? args.command ?? args.sh;
    const argv = ["--cwd", root];
    if (args.raw === true) argv.push("--raw");
    if (args.cache === false || args.no_cache === true || args.noCache === true) argv.push("--no-cache");
    const maxBytes = positiveInt(args.max_bytes ?? args.maxBytes, 1, 0);
    if (maxBytes > 0) argv.push("--max-bytes", String(maxBytes));
    if (typeof sh === "string" && sh.trim()) argv.push("--sh", sh);
    else if (Array.isArray(args.args) && args.args.length > 0) argv.push("--", ...args.args.map(String));
    else return { text: "plexer_batch exec requires string `cmd` or non-empty `args` array", isError: true };
    let out = "",
        err = "";
    const res = await runExecCommand(argv, {
        out: (s) => {
            out += s;
        },
        err: (s) => {
            err += s;
        },
    });
    const combined = out && err ? `${out.trimEnd()}\n${err.trimEnd()}` : (out || err).trimEnd();
    return { text: capText(combined || `(exit ${res.exitCode})`), isError: res.exitCode !== 0 };
}

function parsePatchMode(args) {
    const rawMode = typeof args.mode === "string" ? args.mode.trim().toLowerCase() : "";
    const isDelete = args.delete === true || rawMode === "delete";
    const insertBefore =
        args.insert_before === true ||
        args.insertBefore === true ||
        rawMode === "insert_before" ||
        rawMode === "insertbefore";
    const insertAfter =
        args.insert_after === true ||
        args.insertAfter === true ||
        rawMode === "insert_after" ||
        rawMode === "insertafter";
    if (insertBefore && insertAfter)
        return { error: "plexer_edit patch cannot combine `insert_before` and `insert_after`" };
    if (isDelete && (insertBefore || insertAfter))
        return { error: "plexer_edit patch cannot combine `delete` with `insert_before` or `insert_after`" };
    if (typeof args.body !== "string" && !isDelete)
        return {
            error: "plexer_edit patch requires string `body` (or explicit `delete: true` to delete the target span)",
        };
    return { rawMode, isDelete, insertBefore, insertAfter };
}

async function runMultiPatch(root, ops, opts, onMutate) {
    const [{ applyMultiFilePatch }, { formatImpactTestResult }] = await Promise.all([
        import("../edit/patch.js"),
        import("../test-runner/impact-test.js"),
    ]);
    const r = await applyMultiFilePatch(root, ops, opts);
    if (!r.dryRun && Array.isArray(r.files) && r.files.length) onMutate(r.files.map((f) => f?.file));
    const testText = r.testResult ? `\n\n${r.testResult.formatted ?? formatImpactTestResult(r.testResult)}` : "";
    return { r, testText, lspSuffix: lspSuffixFor(r) };
}

async function editPatch(root, args, dirOverride, onMutate, dryRun) {
    const batchOps = Array.isArray(args.edits) ? args.edits : Array.isArray(args.batch) ? args.batch : null;
    const runTest = args.test === true;
    const rollbackOnFail = args.rollback_on_fail === true || args.rollbackOnFail === true;
    const commonOpts = {
        contextDir: dirOverride,
        lsp: args.lsp === true,
        strictLsp: args.strict_lsp === true || args.strictLsp === true,
        test: runTest,
        rollbackOnFail,
        dryRun,
    };

    if (batchOps) {
        if (batchOps.length === 0)
            return { text: "plexer_edit patch requires a non-empty `edits` array", isError: true };
        const { r, testText, lspSuffix } = await runMultiPatch(root, batchOps, commonOpts, onMutate);
        if (!r.ok) return { text: `${r.error || "batch patch failed"}${testText}`, isError: true };
        const files = r.files ?? [];
        const diffs = files
            .map((f) => f.diff)
            .filter(Boolean)
            .join("\n");
        return {
            text: `${r.dryRun ? "[dry-run] " : ""}patched ${plural(files.length, "file")} atomically\n${diffs}${testText}${lspSuffix}`,
            isError: false,
        };
    }

    if (typeof args.target !== "string" || !args.target.trim())
        return { text: "plexer_edit patch requires string `target` (e.g. file:symbol or file:Lx-Ly)", isError: true };
    const modeInfo = parsePatchMode(args);
    if (modeInfo.error) return { text: modeInfo.error, isError: true };
    const patchSpec = {
        target: args.target,
        body: typeof args.body === "string" ? args.body : "",
        mode: modeInfo.rawMode || undefined,
        insertBefore: modeInfo.insertBefore,
        insertAfter: modeInfo.insertAfter,
        delete: modeInfo.isDelete,
    };
    if (runTest || rollbackOnFail) {
        const { r, testText, lspSuffix } = await runMultiPatch(root, [patchSpec], commonOpts, onMutate);
        if (!r.ok) return { text: `${r.error || "patch failed"}${testText}`, isError: true };
        const f0 = r.files?.[0];
        return {
            text: `${r.dryRun ? "[dry-run] " : ""}patched ${f0?.file ?? args.target}${f0?.diff ? `\n${f0.diff}` : ""}${testText}${lspSuffix}`,
            isError: false,
        };
    }

    const { applyPlexerPatch } = await import("../edit/patch.js");
    const r = await applyPlexerPatch(root, args.target, { ...commonOpts, ...patchSpec });
    if (r.ok && !r.dryRun) onMutate([r.file]);
    return {
        text: r.ok
            ? `${r.dryRun ? "[dry-run] " : ""}patched ${r.file} (${r.oldSpan})\n${r.diff}${lspSuffixFor(r)}`
            : r.error,
        isError: !r.ok,
    };
}

async function editMove(root, args, dirOverride, onMutate, dryRun) {
    const fromArg = typeof args.from === "string" ? args.from.trim() : "",
        toArg = typeof args.to === "string" ? args.to.trim() : "";
    if (!fromArg || !toArg) return { text: "plexer_edit move requires string `from` and `to` paths", isError: true };
    const ctxDir = contextDirFor(root, dirOverride),
        graph = loadGraphCached(ctxDir);
    if (!graph?.nodes?.length) return { text: NO_GRAPH, isError: true };
    const [{ moveFileOrDir }, { warmGrammars }] = await Promise.all([
        import("../edit/move.js"),
        import("../graph/grammars.js"),
    ]);
    await warmGrammars(graph.nodes.filter((n) => n.kind === "file" && n.path).map((n) => n.path));
    let res;
    try {
        res = moveFileOrDir(root, graph, fromArg, toArg, { dryRun, contextDir: ctxDir, rebuildGraph: true });
    } catch (err) {
        let msg = err instanceof Error ? err.message : String(err);
        if (Array.isArray(err?.rollbackErrors) && err.rollbackErrors.length > 0 && !msg.includes("rollback errors:")) {
            msg = `${msg} (rollback errors: ${err.rollbackErrors.join("; ")})`;
        }
        return { text: msg, isError: true };
    }
    if (res._rebuildPromise) await res._rebuildPromise;
    const movedFiles = Array.isArray(res.moved_files) && res.moved_files.length ? res.moved_files : [res.to];
    if (!res.dry_run) onMutate([res.from, ...movedFiles, ...(res.updated_importers ?? [])]);
    let testSuffix = "";
    let testsFailed = false;
    if (args.test === true && !res.dry_run) {
        const { runImpactTests, formatImpactTestResult } = await import("../test-runner/impact-test.js");
        const tr = await runImpactTests(root, {
            contextDir: dirOverride,
            targets: [...movedFiles, ...(res.updated_importers ?? [])],
        });
        testSuffix = `\n\n${tr.formatted ?? formatImpactTestResult(tr)}`;
        testsFailed = Boolean(!tr.ok && !tr.skipped);
    }
    const artSuffix = res.updated_artifacts?.length ? `, ${plural(res.updated_artifacts.length, "artifact")}` : "";
    const impList = res.updated_importers?.length ? `\n  updated: ${res.updated_importers.join(", ")}` : "";
    return {
        text: `${res.dry_run ? "[dry-run] " : ""}moved ${res.from} -> ${res.to} (${plural(res.files_moved, "file")}, ${plural(res.updated_importers.length, "file")} rewritten${artSuffix})${impList}${testSuffix}`,
        isError: testsFailed,
    };
}

async function editRefactor(root, args, dirOverride, onMutate, dryRun) {
    const extra = args.options && typeof args.options === "object" ? args.options : {};
    const op = String(args.op ?? args.refactor_op ?? extra.op ?? "").trim();
    if (!op)
        return {
            text: "plexer_edit refactor requires `op` (change-signature | extract | prune-dead | split-file)",
            isError: true,
        };
    const { runStructuralRefactor, formatRefactorResult } = await import("../edit/refactor.js");
    const posArgs = [args.target ?? extra.target, args.new_name ?? args.extra ?? extra.extra].filter(
        (v) => v !== undefined && v !== null && String(v) !== "",
    );
    const apply = args.apply !== undefined ? Boolean(args.apply) && !dryRun : !dryRun;
    const res = await runStructuralRefactor(root, op, posArgs, {
        contextDir: dirOverride,
        apply,
        test: Boolean(args.test ?? extra.test),
        strict: Boolean(args.strict ?? extra.strict),
        testAll: Boolean(args.test_all ?? args.testAll ?? extra.testAll),
        rollbackOnFail: Boolean(args.rollback_on_fail ?? args.rollbackOnFail ?? extra.rollbackOnFail),
        addParam: args.add_param ?? args.addParam ?? extra.addParam,
        passArg: args.pass_arg ?? args.passArg ?? extra.passArg,
        removeParam: args.remove_param ?? args.removeParam ?? extra.removeParam,
        reorder: args.reorder ?? extra.reorder,
        renameParam: args.rename_param ?? args.renameParam ?? extra.renameParam,
        symbols: args.symbols ?? extra.symbols,
        to: args.to ?? extra.to,
        byCluster: Boolean(args.by_cluster ?? args.byCluster ?? extra.byCluster),
        overwrite: Boolean(args.overwrite ?? extra.overwrite),
        in: args.in ?? extra.in,
    });
    if (res.ok && res.applied && Array.isArray(res.plannedEdits) && res.plannedEdits.length) {
        onMutate(res.plannedEdits.map((e) => e?.file));
    }
    return { text: capText(res.ok ? formatRefactorResult(res) : res.error || "refactor failed"), isError: !res.ok };
}

async function editRename(root, args, dirOverride, onMutate, dryRun) {
    const [{ applyPlexerRename }, { formatImpactTestResult }] = await Promise.all([
        import("../edit/rename.js"),
        import("../test-runner/impact-test.js"),
    ]);
    const r = await applyPlexerRename(root, args.old_name ?? args.oldName, args.new_name ?? args.newName, {
        contextDir: dirOverride,
        in: args.in,
        lsp: args.lsp === true,
        test: args.test === true,
        rollbackOnFail: args.rollback_on_fail === true || args.rollbackOnFail === true,
        dryRun,
    });
    if (r.ok && !r.dryRun) onMutate((r.files ?? []).map((f) => f?.file));
    const testText = r.testResult ? `\n\n${r.testResult.formatted ?? formatImpactTestResult(r.testResult)}` : "";
    return { text: `${r.ok ? r.summary : r.error}${testText}`, isError: !r.ok };
}

export async function runSingleEditTool(root, args, dirOverride, onMutate) {
    const action = String(args.action || "").toLowerCase();
    const dryRun = args.dry_run === true || args.dryRun === true;
    if (action === "patch" || action === "edit") return editPatch(root, args, dirOverride, onMutate, dryRun);
    if (action === "move") return editMove(root, args, dirOverride, onMutate, dryRun);
    if (action === "refactor") return editRefactor(root, args, dirOverride, onMutate, dryRun);
    if (action === "rename") return editRename(root, args, dirOverride, onMutate, dryRun);
    return { text: `unknown plexer_edit action "${action}" (expected edit|patch|rename|move|refactor)`, isError: true };
}
