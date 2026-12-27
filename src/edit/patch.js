import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { loadGraphCached } from "../context/graph-store.js";
import { extractAnyFile } from "../graph/extract-any.js";
import { ensureFreshGraph } from "../graph/refresh.js";
import { checkSyntaxDelta } from "../graph/ast-guard.js";
import { warmGrammars } from "../graph/grammars.js";
import { diagnosticFingerprint, filterDeltaDiagnostics } from "../lsp/format.js";
import { isFileLikeNode, tryLstatSync, tryRealpath, tryStatSync, writeFileAtomic } from "../util/fs.js";
import { qualifiedName } from "../util/graph-types.js";
import { contextDirFor, isSensitivePath } from "../util/paths.js";
import {
    computeLineStarts,
    isHiddenDotPath,
    isOutsideRelativePath,
    lineAnchorHash,
    offsetToLine,
    parseNodeSpan,
    resolveSafeRepoFile,
    plural,
} from "../util/spans.js";
import {
    checkCasUnchanged,
    decodeStrictUtf8,
    fileMode,
    notifyLsp,
    runTestsAndMaybeRollback,
    splitLinesPreservingEols,
} from "./refactor/shared.js";

const normalizeRel = (p) =>
    String(p || "")
        .replace(/\\/g, "/")
        .replace(/^\.\//, "");

const PATCH_MODE_ALIASES = Object.freeze({
    replace: "replace",
    delete: "delete",
    "insert-before": "insertBefore",
    insertbefore: "insertBefore",
    insert_before: "insertBefore",
    "insert-after": "insertAfter",
    insertafter: "insertAfter",
    insert_after: "insertAfter",
});

function joinLinesWithEols(lines, eols, defaultEol, hadTrailingNewline) {
    if (lines.length === 0) return "";
    let out = "";
    for (let i = 0; i < lines.length; i++) {
        const lineEol =
            eols[i] !== undefined ? eols[i] : i < lines.length - 1 ? defaultEol : hadTrailingNewline ? defaultEol : "";
        out += lines[i] + lineEol;
    }
    if (hadTrailingNewline && !out.endsWith("\n")) out += defaultEol;
    if (!hadTrailingNewline && out.endsWith("\n") && eols[lines.length - 1] === "") {
        // Never fabricate a trailing newline absent from the original file.
        out = out.replace(/\r?\n$/, "");
    }
    return out;
}

function resolvePatchMode(spec) {
    const flagModes = [];
    if (spec?.delete) flagModes.push("delete");
    if (spec?.insertBefore) flagModes.push("insertBefore");
    if (spec?.insertAfter) flagModes.push("insertAfter");
    if (flagModes.length > 1) {
        return { error: `Conflicting patch mode flags: ${flagModes.join(", ")}. Specify only one mode.` };
    }
    let mode;
    if (spec?.mode !== undefined && spec?.mode !== null && spec?.mode !== "") {
        const alias = String(spec.mode).trim().toLowerCase();
        const parsedMode = Object.hasOwn(PATCH_MODE_ALIASES, alias) && PATCH_MODE_ALIASES[alias];
        if (!parsedMode) {
            return {
                error: `Invalid patch mode "${spec.mode}". Expected replace, insert-before, insert-after, or delete.`,
            };
        }
        if (flagModes.length === 1 && flagModes[0] !== parsedMode) {
            return { error: `Conflicting patch mode "${spec.mode}" and flag "${flagModes[0]}".` };
        }
        mode = parsedMode;
    } else {
        mode = flagModes[0] ?? "replace";
    }
    if (mode !== "delete" && (spec?.body === undefined || spec?.body === null || typeof spec.body !== "string")) {
        return { error: `Patch mode "${mode}" requires a string body.` };
    }
    return { mode };
}

async function readPreEditLspBaseline(lspPool, absRoot, rel, absFile, forceRun, timeoutMs, strictLsp) {
    const fileMtimeMs = absFile ? tryStatSync(absFile)?.mtimeMs : undefined;
    const cached =
        typeof lspPool.getCachedDiagnostics === "function" ? lspPool.getCachedDiagnostics(absRoot, rel) : null;
    const cacheFresh =
        cached &&
        (cached.mtimeMs !== undefined && fileMtimeMs !== undefined
            ? cached.mtimeMs === fileMtimeMs
            : cached.updatedAt !== undefined && fileMtimeMs !== undefined
              ? cached.updatedAt >= fileMtimeMs
              : Boolean(cached.updatedAt === undefined ? cached.warm : cached.updatedAt > 0));
    const hasUpdated = cached?.updatedAt === undefined ? Boolean(cached?.warm) : cached.updatedAt > 0;
    if (cached?.warm && cacheFresh && (hasUpdated || !forceRun)) {
        return {
            hasBaseline: hasUpdated,
            source: "cache",
            fingerprints: (cached.diagnostics ?? []).map(diagnosticFingerprint),
            error: null,
        };
    }
    if (!forceRun || typeof lspPool.runDiagnostics !== "function") {
        return { hasBaseline: false, source: "none", fingerprints: [], error: null };
    }
    try {
        const res = await lspPool.runDiagnostics(absRoot, { file: rel, preferLsp: true, timeoutMs });
        const source = res?.source ?? "none";
        return {
            hasBaseline: Boolean(res && source !== "none"),
            source,
            fingerprints: (res?.diagnostics ?? []).map(diagnosticFingerprint),
            error: null,
        };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (strictLsp) {
            return {
                hasBaseline: false,
                source: "none",
                fingerprints: [],
                error: `LSP baseline failed on ${rel}: ${msg}`,
            };
        }
        return { hasBaseline: false, source: "none", fingerprints: [], error: msg };
    }
}

async function openPatchLspSession(absRoot, targets, opts) {
    if (opts.dryRun || (!opts.lspPool && !opts.strictLsp && !opts.lsp)) return { session: null, error: null };
    let tempPool = null;
    let lspPool;
    try {
        lspPool = opts.lspPool ?? (tempPool = (await import("../lsp/pool.js")).createLspPool());
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { session: null, error: opts.strictLsp ? `strictLsp: failed to start LSP pool (${msg})` : null };
    }
    const forceRun = Boolean(opts.lsp || opts.strictLsp);
    const timeoutMs = opts.lspTimeoutMs ?? (forceRun ? 5000 : 800);
    const beforeByRel = new Map();
    const unavailable = [];
    try {
        for (const t of targets) {
            const base = await readPreEditLspBaseline(
                lspPool,
                absRoot,
                t.rel,
                t.abs,
                forceRun,
                timeoutMs,
                Boolean(opts.strictLsp),
            );
            beforeByRel.set(t.rel, base);
            if (opts.strictLsp && (base.source === "none" || base.error)) {
                unavailable.push(base.error || `${t.rel}: LSP returned source "none"`);
            }
        }
    } catch (err) {
        if (tempPool) await tempPool.shutdownAll();
        const msg = err instanceof Error ? err.message : String(err);
        return { session: null, error: opts.strictLsp ? `strictLsp: LSP session failed (${msg})` : null };
    }
    if (opts.strictLsp && unavailable.length > 0) {
        if (tempPool) await tempPool.shutdownAll();
        return {
            session: null,
            error: `strictLsp rejected patch: LSP unavailable (${unavailable.join("; ")}). Zero files were written.`,
        };
    }
    return { session: { lspPool, tempPool, forceRun, timeoutMs, beforeByRel }, error: null };
}

async function readPostEditLspDiags(session, absRoot, target, notified, strictLsp) {
    const { lspPool, forceRun, timeoutMs } = session;
    if (!notified?.warm && !forceRun) return { diagnostics: [], source: "none", error: null };
    if (typeof lspPool.runDiagnostics === "function") {
        try {
            const res = await lspPool.runDiagnostics(absRoot, { file: target.rel, preferLsp: true, timeoutMs });
            const source = res?.source ?? (Array.isArray(res?.diagnostics) ? "lsp" : "none");
            if (Array.isArray(res?.diagnostics)) return { diagnostics: res.diagnostics, source, error: null };
            if (strictLsp && source === "none")
                return { diagnostics: [], source: "none", error: `${target.rel}: LSP returned source "none"` };
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (strictLsp) return { diagnostics: [], source: "none", error: `${target.rel}: ${msg}` };
        }
    }
    const cached =
        typeof lspPool.getCachedDiagnostics === "function" ? lspPool.getCachedDiagnostics(absRoot, target.rel) : null;
    if (cached?.diagnostics)
        return { diagnostics: cached.diagnostics, source: cached.warm ? "cache" : "none", error: null };
    return { diagnostics: [], source: "none", error: null };
}

async function collectPostEditLspDelta(session, absRoot, targets, strictLsp = false) {
    if (!session) return { lspDiagnostics: [], lspUnavailableError: null };
    const { lspPool } = session;
    const notifiedByRel = new Map();
    for (const t of targets) {
        const notified =
            typeof lspPool.notifyFileChanged === "function"
                ? lspPool.notifyFileChanged(absRoot, t.rel, t.afterText, { save: true })
                : { warm: false };
        notifiedByRel.set(t.rel, notified);
    }
    const delta = [];
    const unavailableErrors = [];
    for (const t of targets) {
        const pre = session.beforeByRel.get(t.rel) ?? { hasBaseline: false, fingerprints: [] };
        const notified = notifiedByRel.get(t.rel) ?? { warm: false };
        const post = await readPostEditLspDiags(session, absRoot, t, notified, strictLsp);
        if (strictLsp && (post.source === "none" || post.error)) {
            unavailableErrors.push(post.error || `${t.rel}: LSP returned source "none"`);
        }
        const filtered = filterDeltaDiagnostics(post.diagnostics, {
            beforeFingerprints: pre.fingerprints.length > 0 ? pre.fingerprints : null,
            touchedLines: pre.hasBaseline ? null : computePostEditIntervals(t.plans),
            relFile: t.rel,
        });
        for (const d of filtered) delta.push(d);
    }
    return {
        lspDiagnostics: delta,
        lspUnavailableError:
            unavailableErrors.length > 0
                ? `strictLsp: LSP unavailable during post-edit check (${unavailableErrors.join("; ")})`
                : null,
    };
}

/** Restores the files and tells the language server about each one that was restored. */
function rollbackFiles(files, absRoot, lspPool) {
    const restored = new Set();
    const restoreErrors = restoreStagedFiles(files, restored);
    for (const f of files) if (restored.has(f)) notifyLsp(lspPool, absRoot, f.rel, f.beforeText);
    return { restored, restoreErrors };
}

function maybeRollbackForLspGuard({ lspDiagnostics, lspUnavailableError }, files, session, absRoot) {
    const errors = lspDiagnostics.filter((d) => d.severity === "error");
    if (!lspUnavailableError && errors.length === 0) return null;
    const { restored, restoreErrors } = rollbackFiles(files, absRoot, session.lspPool);
    const rolledBack = restoreErrors.length === 0;
    const rollbackErrors = rolledBack ? {} : { rollbackErrors: restoreErrors };
    const warn = rolledBack ? "" : ` Restore errors: ${restoreErrors.join("; ")}`;
    if (lspUnavailableError) {
        return {
            ok: false,
            lspUnavailable: true,
            lspDiagnostics,
            rolledBack,
            ...rollbackErrors,
            error: `${lspUnavailableError}; ${rolledBack ? "rolled back." : "rollback had errors."}${warn}`,
        };
    }
    const [first] = errors;
    const msg = String(first.message || "")
        .replace(/\s+/g, " ")
        .trim();
    return {
        ok: false,
        error: `LSP guard rejected edit (${plural(errors.length, "new error")}: ${first.file || "file"}:L${first.line || 1} ${msg}); rolled back ${restored.size}/${plural(files.length, "file")}.${warn}`,
        lspDiagnostics,
        rolledBack,
        ...rollbackErrors,
    };
}

/**
 * Compares the diagnostics of the language server before and after `write`. A returned `failure` also has `extra`.
 * With `strictLsp`, new errors undo the write.
 */
async function writeWithLspGuard(absRoot, files, opts, extra, write) {
    const { session, error } = await openPatchLspSession(absRoot, files, opts);
    if (error) return { failure: { ok: false, lspUnavailable: true, rolledBack: false, ...extra, error } };
    try {
        const failure = write();
        if (failure) return { failure };
        const delta = await collectPostEditLspDelta(session, absRoot, files, Boolean(opts.strictLsp));
        const rejection = opts.strictLsp ? maybeRollbackForLspGuard(delta, files, session, absRoot) : null;
        return rejection ? { failure: { ...rejection, ...extra } } : { lspDiagnostics: delta.lspDiagnostics };
    } finally {
        await closePatchLspSession(session);
    }
}

/** Refreshes the graph and runs the tests that `opts` asks for. A returned `failure` also has `extra`. */
async function refreshAndTest(absRoot, ctxDir, files, opts, extra) {
    const refreshWarning = await refreshGraphBestEffort(absRoot, ctxDir, opts);
    const outcome = await runTestsAndMaybeRollback({
        absRoot,
        ctxDir,
        targets: files.map((f) => f.rel),
        opts,
        label: "patch",
        rollbackFn: () => rollbackFiles(files, absRoot, opts.lspPool).restoreErrors,
    });
    if (!outcome.testsFailed) return { refreshWarning, testResult: outcome.testResult };
    const finalRefreshWarn = outcome.refreshWarning ?? refreshWarning;
    return {
        failure: {
            ok: false,
            testsFailed: true,
            rolledBack: outcome.rolledBack,
            ...(outcome.rollbackErrors.length ? { rollbackErrors: outcome.rollbackErrors } : {}),
            testResult: outcome.testResult,
            ...extra,
            error: outcome.error,
            ...(finalRefreshWarn ? { refreshWarning: finalRefreshWarn } : {}),
        },
    };
}

async function closePatchLspSession(session) {
    if (!session?.tempPool) return;
    const pool = session.tempPool;
    session.tempPool = null;
    await pool.shutdownAll();
}

function verifyLineHashAnchors(rel, lines, range, parsed, expectedHash) {
    const checkOne = (ln, want) => {
        if (!want) return null;
        const normWant = String(want).trim().toLowerCase();
        const actual = lineAnchorHash(lines[ln - 1]);
        if (actual !== normWant) {
            return `Hash anchor mismatch at ${rel}:L${ln} (expected #${normWant}, got #${actual}); re-read with --hashes before retrying.`;
        }
        return null;
    };
    return checkOne(range.start, parsed?.startHash ?? expectedHash) || checkOne(range.end, parsed?.endHash);
}

function parseTargetSuffix(filePart, targetPart, rawSpec) {
    const rangeM = /^L?(\d+)(?:#([0-9a-f]{2}))?(?:-L?(\d+)(?:#([0-9a-f]{2}))?)?$/i.exec(targetPart);
    if (rangeM) {
        const start = Number(rangeM[1]);
        const end = rangeM[3] ? Number(rangeM[3]) : start;
        const startHash = rangeM[2]?.toLowerCase() ?? null;
        const endHash = rangeM[4]?.toLowerCase() ?? null;
        return start < 1 || end < start
            ? { error: `Invalid line range in "${rawSpec}".` }
            : {
                  filePart,
                  mode: "range",
                  start,
                  end,
                  ...(startHash ? { startHash } : {}),
                  ...(endHash ? { endHash } : {}),
              };
    }
    // Reject malformed line hash anchors like `file.js:L1#zz` instead of treating as a symbol name (RA-067).
    if (/^L?\d+#/i.test(targetPart) || /^L?\d+-L?\d+#/i.test(targetPart)) {
        return {
            error: `Invalid line hash anchor "${targetPart}" in "${rawSpec}". Expected 2 hex digits (e.g. L1#ab).`,
        };
    }
    return targetPart
        ? { filePart, mode: "symbol", symbol: targetPart }
        : { error: `Missing symbol or range in "${rawSpec}".` };
}

function parsePatchSpec(spec, absRoot = null, graph = null) {
    const raw = String(spec || "").trim();
    const firstColon = raw.indexOf(":");
    const lastColon = raw.lastIndexOf(":");
    if (lastColon <= 0) return { error: `Invalid patch target "${spec}". Expected <file:symbol> or <file:Lx-Ly>.` };

    // Handle multi-colon targets like `a.luau:Module:method` by checking earlier colons that match a real file/graph
    // node.
    if (firstColon > 0 && firstColon !== lastColon && (absRoot || graph?.nodes?.length)) {
        let idx = raw.indexOf(":");
        while (idx > 0 && idx < lastColon) {
            const candidateFile = raw.slice(0, idx).trim();
            const normCand = normalizeRel(candidateFile);
            const onDisk =
                absRoot &&
                !isOutsideRelativePath(relative(absRoot, resolve(absRoot, candidateFile))) &&
                Boolean(tryLstatSync(resolve(absRoot, candidateFile)));
            const inGraph = graph?.nodes?.some((n) => {
                const p = normalizeRel(n.path || n.file);
                return p && (p === normCand || p.endsWith(`/${normCand}`));
            });
            if (onDisk || inGraph) {
                return parseTargetSuffix(candidateFile, raw.slice(idx + 1).trim(), raw);
            }
            idx = raw.indexOf(":", idx + 1);
        }
    }
    return parseTargetSuffix(raw.slice(0, lastColon).trim(), raw.slice(lastColon + 1).trim(), raw);
}

export function resolvePatchTargetFile(absRoot, realRoot, graph, filePart) {
    const relCandidate = isAbsolute(filePart) ? relative(absRoot, filePart) : filePart;
    const direct = resolve(absRoot, relCandidate);
    const directRel = relative(absRoot, direct);
    if (isOutsideRelativePath(directRel))
        return { error: `Refusing to edit file outside repository root: ${filePart}` };
    if (isSensitivePath(directRel) || isHiddenDotPath(directRel))
        return { error: `Refusing to edit sensitive or hidden path: ${filePart}` };
    const lst = tryLstatSync(direct);
    if (lst) {
        if (lst.isSymbolicLink()) return { error: `Refusing to edit symlink path: ${filePart}` };
        const safe = resolveSafeRepoFile(absRoot, realRoot, relCandidate, { noSymlinks: true });
        if (!safe)
            return {
                error: lst.isDirectory()
                    ? `Refusing to edit directory: ${filePart}`
                    : `Refusing to edit unsafe or sensitive path: ${filePart}`,
            };
        return { rel: normalizeRel(safe.rel), abs: safe.realFile };
    }
    if (!graph?.nodes?.length) return { error: `File not found: ${filePart}` };
    const norm = normalizeRel(directRel);
    const matches = [...new Set(graph.nodes.map((n) => normalizeRel(n.path || n.file)).filter(Boolean))].filter(
        (f) => f === norm || f.endsWith(`/${norm}`),
    );
    if (matches.length === 1) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, matches[0], { noSymlinks: true });
        return safe
            ? { rel: normalizeRel(safe.rel), abs: safe.realFile }
            : { error: `Refusing to edit unsafe or non-regular file: ${matches[0]}` };
    }
    return {
        error:
            matches.length > 1
                ? `Ambiguous file "${filePart}" matches: ${matches.slice(0, 5).join(", ")}`
                : `File not found: ${filePart}`,
    };
}

async function extractLiveFileNodes(rel, source) {
    if (!rel || typeof source !== "string") return null;
    try {
        await warmGrammars([rel]);
        return extractAnyFile(rel, source)?.nodes ?? null;
    } catch (err) {
        if (process.env.PLEXER_DEBUG) {
            process.emitWarning(
                `extractLiveFileNodes failed on ${rel}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }
    return null;
}

function resolveTargetLineRange(parsed, graph, rel, lineCount, liveNodes = null) {
    let start = parsed.start;
    let end = parsed.end;
    let symbolName = null;
    if (parsed.mode === "symbol") {
        const q = parsed.symbol.toLowerCase();
        const pool = Array.isArray(liveNodes) && liveNodes.length > 0 ? liveNodes : (graph?.nodes ?? []);
        const exact = pool.filter((n) => {
            if (normalizeRel(n.path || n.file) !== rel || isFileLikeNode(n)) return false;
            const name = String(n.name || "").toLowerCase();
            const qual = String(qualifiedName(n) || n.name || "").toLowerCase();
            return name === q || qual === q || qual.endsWith(`.${q}`) || qual.endsWith(`:${q}`);
        });
        if (exact.length === 0) return { error: `Symbol "${parsed.symbol}" not found in ${rel}.` };
        if (exact.length > 1)
            return {
                error: `Symbol "${parsed.symbol}" is ambiguous in ${rel}: ${exact.map((n) => `${n.name} (${n.span})`).join(", ")}. Specify <file:Lx-Ly>.`,
            };
        const sp = parseNodeSpan(exact[0]);
        if (!sp?.start) return { error: `Symbol "${parsed.symbol}" has no line span.` };
        start = sp.start;
        end = Math.max(sp.start, sp.end ?? sp.start);
        symbolName = exact[0].name;
    }
    if (start < 1 || end > lineCount)
        return { error: `Range L${start}-L${end} out of bounds for ${rel} (${lineCount} lines).` };
    return { start, end, symbolName };
}

function formatCompactPatchDiff(rel, start, end, oldLines, newLines) {
    return [
        `--- ${rel}:L${start}-L${end} (${oldLines.length}L -> ${newLines.length}L)`,
        ...oldLines.slice(0, 12).map((l) => `- ${l}`),
        ...(oldLines.length > 12 ? [`- … (+${oldLines.length - 12} removed lines)`] : []),
        ...newLines.slice(0, 16).map((l) => `+ ${l}`),
        ...(newLines.length > 16 ? [`+ … (+${newLines.length - 16} added lines)`] : []),
    ].join("\n");
}

function splicePatchLinesAndEols(lines, eols, range, mode, replacementLines, defaultEol, hadTrailingNewline) {
    const nextLines = [...lines];
    const nextEols = [...eols];
    const mkReplEols = (count, tailEol) => replacementLines.map((_, idx) => (idx < count - 1 ? defaultEol : tailEol));
    if (mode === "replace") {
        const tailEol = eols[range.end - 1] ?? (hadTrailingNewline ? defaultEol : "");
        nextLines.splice(range.start - 1, range.end - range.start + 1, ...replacementLines);
        nextEols.splice(range.start - 1, range.end - range.start + 1, ...mkReplEols(replacementLines.length, tailEol));
    } else if (mode === "delete") {
        nextLines.splice(range.start - 1, range.end - range.start + 1);
        nextEols.splice(range.start - 1, range.end - range.start + 1);
    } else if (mode === "insertBefore") {
        nextLines.splice(range.start - 1, 0, ...replacementLines);
        nextEols.splice(range.start - 1, 0, ...replacementLines.map(() => defaultEol));
    } else {
        const prevEol = nextEols[range.end - 1];
        if (!prevEol && replacementLines.length > 0) nextEols[range.end - 1] = defaultEol;
        const tailEol = prevEol ? defaultEol : "";
        nextLines.splice(range.end, 0, ...replacementLines);
        nextEols.splice(range.end, 0, ...mkReplEols(replacementLines.length, tailEol));
    }
    return { nextLines, nextEols };
}

export async function applyPlexerPatch(rootDir, targetSpec, opts = {}) {
    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const ctxDir = contextDirFor(absRoot, opts.contextDir);
    const graph = opts.graph ?? loadGraphCached(ctxDir);
    // `find` is for batches only.
    const op = { ...opts, target: targetSpec, find: undefined };
    const { stagedFiles, ...stageFailure } = await stagePatchOperations(absRoot, realRoot, graph, [op]);
    if (stageFailure.error) return { ok: false, ...stageFailure };
    const [file] = stagedFiles;
    const [plan] = file.plans;
    const { mode, replacementLines } = plan;

    const { nextLines, nextEols } = splicePatchLinesAndEols(
        file.origLines,
        file.origEols,
        plan,
        mode,
        replacementLines,
        file.eol,
        file.hadTrailingNewline,
    );
    file.afterText = joinLinesWithEols(nextLines, nextEols, file.eol, file.hadTrailingNewline && nextLines.length > 0);

    if (!opts.skipSyntaxGuard) {
        const guard = await checkSyntaxDelta(file.abs, file.beforeText, file.afterText);
        if (!guard.ok) {
            return {
                ok: false,
                error: `AST syntax guard rejected patch on ${file.rel}: introduced ${plural(guard.delta, "syntax error")} near L${guard.firstErrorLine ?? plan.start}${guard.firstErrorSnippet ? ` ("${guard.firstErrorSnippet}")` : ""}.`,
                syntaxGuard: guard,
            };
        }
    }

    let lspDiagnostics = [];
    let tested = {};
    if (!opts.dryRun) {
        const written = await writeWithLspGuard(absRoot, stagedFiles, opts, {}, () => {
            const casErr = checkCasUnchanged(file.abs, file.originalBytes, file.rel);
            if (casErr) return { ok: false, conflict: true, error: casErr };
            writeFileAtomic(file.abs, file.afterText, { mode: file.originalMode });
        });
        if (written.failure) return written.failure;
        lspDiagnostics = written.lspDiagnostics;
        tested = await refreshAndTest(absRoot, ctxDir, stagedFiles, opts, { file: file.rel });
        if (tested.failure) return tested.failure;
    }
    const removedLines = file.origLines.slice(plan.pos, plan.pos + plan.deleteCount);
    return {
        ok: true,
        dryRun: Boolean(opts.dryRun),
        file: file.rel,
        symbol: plan.symbolName,
        mode,
        oldSpan: `L${plan.start}-L${plan.end}`,
        linesRemoved: removedLines.length,
        linesAdded: replacementLines.length,
        diff: formatCompactPatchDiff(file.rel, plan.start, plan.end, removedLines, replacementLines),
        ...(lspDiagnostics.length > 0 ? { lspDiagnostics } : {}),
        ...(tested.testResult ? { testResult: tested.testResult } : {}),
        ...(tested.refreshWarning ? { refreshWarning: tested.refreshWarning } : {}),
    };
}

function planSingleOpSplice(op, opIndex, range) {
    const modeRes = resolvePatchMode(op);
    if (modeRes.error) return { error: modeRes.error };
    const { mode } = modeRes;
    const replacementLines =
        mode === "delete" ? [] : String(op.body).replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    let pos;
    let deleteCount;
    if (mode === "replace" || mode === "delete") {
        pos = range.start - 1;
        deleteCount = range.end - range.start + 1;
    } else if (mode === "insertBefore") {
        pos = range.start - 1;
        deleteCount = 0;
    } else {
        pos = range.end;
        deleteCount = 0;
    }
    return {
        opIndex,
        mode,
        start: range.start,
        end: range.end,
        symbolName: range.symbolName,
        pos,
        deleteCount,
        replacementLines,
    };
}

function detectOverlappingPlans(rel, plans) {
    for (let i = 0; i < plans.length; i++) {
        const a = plans[i];
        const aEnd = a.pos + a.deleteCount;
        for (let j = i + 1; j < plans.length; j++) {
            const b = plans[j];
            const bEnd = b.pos + b.deleteCount;
            if (a.deleteCount > 0 && b.deleteCount > 0 && a.pos < bEnd && b.pos < aEnd) {
                return `Overlapping patch operations on ${rel}: L${a.start}-L${a.end} overlaps L${b.start}-L${b.end}.`;
            }
            if (a.deleteCount > 0 && b.deleteCount === 0 && b.pos > a.pos && b.pos < aEnd) {
                return `Patch insert on ${rel} lands inside replaced/deleted span L${a.start}-L${a.end}.`;
            }
            if (b.deleteCount > 0 && a.deleteCount === 0 && a.pos > b.pos && a.pos < bEnd) {
                return `Patch insert on ${rel} lands inside replaced/deleted span L${b.start}-L${b.end}.`;
            }
        }
    }
    return null;
}

function restoreStagedFiles(files, restoredOut = null) {
    const errors = [];
    for (let i = files.length - 1; i >= 0; i--) {
        const f = files[i];
        try {
            const curBytes = readFileSync(f.abs);
            const expectedAfter = Buffer.from(f.afterText, "utf8");
            if (!curBytes.equals(expectedAfter)) {
                errors.push(
                    `${f.rel}: modified concurrently after write; skipped rollback to avoid clobbering newer changes`,
                );
                continue;
            }
            writeFileAtomic(f.abs, f.originalBytes, { mode: f.originalMode });
            restoredOut?.add(f);
        } catch (err) {
            errors.push(`${f.rel}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return errors;
}

function buildFindReplacePlans(staged, op, opIndex) {
    const needle = String(op.find).replace(/\r\n/g, "\n");
    if (!needle) return { error: `Empty find string in patch op ${opIndex} on ${staged.rel}.` };
    const rawRepl = op.replace !== undefined ? op.replace : op.new;
    if (typeof rawRepl !== "string") {
        return { error: `Missing replace string in patch op ${opIndex} on ${staged.rel}.` };
    }
    const replStr = rawRepl.replace(/\r\n/g, "\n");
    // Match against full LF text including trailing newline so `find: "b\n"` matches the final line (RA-069).
    const hayNoNl = staged.origLines.join("\n");
    const hay = staged.hadTrailingNewline ? `${hayNoNl}\n` : hayNoNl;
    const matches = [];
    let searchFrom = 0;
    while (searchFrom <= hay.length) {
        const idx = hay.indexOf(needle, searchFrom);
        if (idx < 0) break;
        matches.push(idx);
        if (!op.replaceAll && matches.length > 1) {
            return {
                error: `Find target matched multiple times in ${staged.rel} (op ${opIndex}); include more context or set replaceAll: true.`,
            };
        }
        searchFrom = idx + needle.length;
    }
    if (matches.length === 0) {
        return { error: `Find target not found in ${staged.rel} (op ${opIndex}).` };
    }

    const lineStarts = computeLineStarts(hayNoNl);
    const trimSharedNl = needle.endsWith("\n") && replStr.endsWith("\n") && needle.length > 1;
    const effNeedle = trimSharedNl ? needle.slice(0, -1) : needle;
    const effRepl = trimSharedNl ? replStr.slice(0, -1) : replStr;
    const deleteWholeWithNl = effRepl === "" && effNeedle.endsWith("\n");

    const clusters = [];
    for (const idx of matches) {
        const matchEnd = idx + effNeedle.length;
        const startLine = offsetToLine(lineStarts, idx);
        const endLine = offsetToLine(lineStarts, Math.max(idx, matchEnd - 1));
        const prev = clusters[clusters.length - 1];
        if (prev && startLine <= prev.endLine) {
            prev.endLine = Math.max(prev.endLine, endLine);
            prev.hits.push(idx);
        } else {
            clusters.push({ startLine, endLine, hits: [idx] });
        }
    }

    const plans = [];
    for (const cl of clusters) {
        const sliceBase = lineStarts[cl.startLine - 1];
        const rawSlice = staged.origLines.slice(cl.startLine - 1, cl.endLine).join("\n");
        const origSliceText = deleteWholeWithNl ? `${rawSlice}\n` : rawSlice;
        let out = "";
        let cursor = 0;
        for (const hitIdx of cl.hits) {
            const relIdx = hitIdx - sliceBase;
            out += origSliceText.slice(cursor, relIdx) + effRepl;
            cursor = relIdx + effNeedle.length;
        }
        out += origSliceText.slice(cursor);
        // Q9 / RA-069: `replace: ""` targeting a full line deletes the line cleanly without leaving a blank line.
        const matchedEntireSlice = effRepl === "" && out === "" && rawSlice !== "";
        const deleteWholeLine = matchedEntireSlice || (deleteWholeWithNl && out === "");
        const cleanLines = deleteWholeLine
            ? []
            : out.endsWith("\n") && deleteWholeWithNl
              ? out.slice(0, -1).split("\n")
              : out.split("\n");
        plans.push({
            opIndex,
            mode: deleteWholeLine ? "delete" : "replace",
            symbolName: null,
            start: cl.startLine,
            end: cl.endLine,
            pos: cl.startLine - 1,
            deleteCount: cl.endLine - cl.startLine + 1,
            replacementLines: cleanLines,
        });
    }
    return { plans };
}

/** Turns `{ file, edits: [...] }` into one operation per edit. */
function expandFindReplaceOps(ops) {
    const out = [];
    for (const [idx, op] of ops.entries()) {
        if (typeof op?.file !== "string" || !Array.isArray(op.edits)) {
            out.push(op);
            continue;
        }
        if (op.edits.length === 0) {
            return { error: `Patch operation at index ${idx} for ${op.file} has an empty edits array.` };
        }
        for (const sub of op.edits) {
            if (!sub || typeof sub !== "object") {
                return { error: `Invalid nested edit entry in patch operation ${idx} for ${op.file}.` };
            }
            const find = sub.find !== undefined ? sub.find : sub.old;
            if (typeof find !== "string") {
                return {
                    error: `Missing string find target in nested edit entry of patch operation ${idx} for ${op.file}.`,
                };
            }
            out.push({
                file: op.file,
                find,
                replace: sub.replace !== undefined ? sub.replace : sub.new,
                replaceAll: Boolean(sub.replaceAll ?? sub.replace_all),
            });
        }
    }
    return { ops: out };
}

function readStagedFile({ rel, abs }) {
    const originalBytes = readFileSync(abs);
    const { text: beforeText, error } = decodeStrictUtf8(originalBytes, rel);
    if (error) return { error };
    const { lines, eols, hadTrailingNewline } = splitLinesPreservingEols(beforeText, { dropEmpty: true });
    return {
        rel,
        abs,
        originalBytes,
        originalMode: fileMode(abs),
        beforeText,
        afterText: beforeText,
        eol: beforeText.includes("\r\n") ? "\r\n" : "\n",
        origEols: eols,
        hadTrailingNewline,
        origLines: lines,
        plans: [],
    };
}

async function stagePatchOperations(absRoot, realRoot, graph, ops) {
    const stagedByAbs = new Map();
    for (const [i, op] of ops.entries()) {
        if (!op || typeof op !== "object") return { error: `Invalid patch operation at index ${i}.` };
        const isFindReplace = typeof op.file === "string" && typeof op.find === "string";
        const parsed = isFindReplace ? { filePart: op.file.trim() } : parsePatchSpec(op.target, absRoot, graph);
        if (parsed.error) return { error: parsed.error };
        const fileRes = resolvePatchTargetFile(absRoot, realRoot, graph, parsed.filePart);
        if (fileRes.error) return { error: fileRes.error };

        const staged = stagedByAbs.get(fileRes.abs) ?? readStagedFile(fileRes);
        if (staged.error) return { error: staged.error };
        stagedByAbs.set(fileRes.abs, staged);

        if (isFindReplace) {
            const { plans, error } = buildFindReplacePlans(staged, op, i);
            if (error) return { error };
            staged.plans.push(...plans);
            continue;
        }
        if (parsed.mode === "symbol") staged.liveNodes ??= await extractLiveFileNodes(staged.rel, staged.beforeText);
        const range = resolveTargetLineRange(parsed, graph, staged.rel, staged.origLines.length, staged.liveNodes);
        if (range.error) return { error: range.error };
        const hashErr = verifyLineHashAnchors(staged.rel, staged.origLines, range, parsed, op.expectedHash);
        if (hashErr) return { hashMismatch: true, error: hashErr };
        const plan = planSingleOpSplice(op, i, range);
        if (plan.error) return { error: plan.error };
        staged.plans.push(plan);
    }
    return { stagedFiles: [...stagedByAbs.values()] };
}

function buildStagedPatchDiffs(stagedFiles) {
    const fileSummaries = [];
    const opSummaries = [];

    for (const f of stagedFiles) {
        const overlapErr = detectOverlappingPlans(f.rel, f.plans);
        if (overlapErr) return { error: overlapErr };

        const sortedPlans = [...f.plans].sort(
            (a, b) =>
                b.pos - a.pos || (b.deleteCount > 0 ? 1 : 0) - (a.deleteCount > 0 ? 1 : 0) || b.opIndex - a.opIndex,
        );

        let nextLines = [...f.origLines];
        let nextEols = [...f.origEols];
        for (const p of sortedPlans) {
            const res = splicePatchLinesAndEols(
                nextLines,
                nextEols,
                { start: p.pos + 1, end: p.pos + p.deleteCount },
                p.mode === "replace" && p.deleteCount === 0 ? "insertBefore" : p.mode,
                p.replacementLines,
                f.eol,
                f.hadTrailingNewline,
            );
            nextLines = res.nextLines;
            nextEols = res.nextEols;
        }
        f.afterText = joinLinesWithEols(nextLines, nextEols, f.eol, f.hadTrailingNewline && nextLines.length > 0);

        let linesRemoved = 0;
        let linesAdded = 0;
        const diffs = [];
        const symbols = [];
        for (const p of f.plans) {
            const oldSlice = p.deleteCount > 0 ? f.origLines.slice(p.pos, p.pos + p.deleteCount) : [];
            linesRemoved += oldSlice.length;
            linesAdded += p.replacementLines.length;
            if (p.symbolName) symbols.push(p.symbolName);
            const diff = formatCompactPatchDiff(f.rel, p.start, p.end, oldSlice, p.replacementLines);
            diffs.push(diff);
            opSummaries.push({
                index: p.opIndex,
                file: f.rel,
                symbol: p.symbolName,
                mode: p.mode,
                oldSpan: `L${p.start}-L${p.end}`,
                linesRemoved: oldSlice.length,
                linesAdded: p.replacementLines.length,
                diff,
            });
        }
        fileSummaries.push({
            file: f.rel,
            opsCount: f.plans.length,
            symbols,
            linesRemoved,
            linesAdded,
            diff: diffs.join("\n"),
        });
    }
    opSummaries.sort((a, b) => a.index - b.index);
    return { fileSummaries, opSummaries };
}

async function verifyPatchSyntaxGuards(stagedFiles) {
    await warmGrammars(stagedFiles.map((f) => f.abs));
    const syntaxFailures = [];
    for (const f of stagedFiles) {
        const guard = await checkSyntaxDelta(f.abs, f.beforeText, f.afterText);
        if (!guard.ok) {
            syntaxFailures.push({
                file: f.rel,
                delta: guard.delta,
                firstErrorLine: guard.firstErrorLine,
                firstErrorSnippet: guard.firstErrorSnippet ?? "",
                syntaxGuard: guard,
                error: `AST syntax guard rejected patch on ${f.rel}: introduced ${plural(guard.delta, "syntax error")} near L${guard.firstErrorLine ?? 1}${guard.firstErrorSnippet ? ` ("${guard.firstErrorSnippet}")` : ""}.`,
            });
        }
    }
    if (syntaxFailures.length === 0) return null;
    return {
        ok: false,
        rolledBack: false,
        syntaxFailures,
        error: `AST syntax guard rejected multi-file patch (${plural(syntaxFailures.length, "file")}): ${syntaxFailures.map((s) => `${s.file}:L${s.firstErrorLine ?? 1}`).join(", ")}.`,
    };
}

function commitStagedFiles(stagedFiles, writeFn) {
    for (const f of stagedFiles) {
        const casErr = checkCasUnchanged(f.abs, f.originalBytes, f.rel);
        if (casErr) return { ok: false, conflict: true, rolledBack: false, failedFile: f.rel, error: casErr };
    }
    const written = [];
    for (const f of stagedFiles) {
        const casErr = checkCasUnchanged(f.abs, f.originalBytes, f.rel);
        if (casErr) {
            const restoreErrors = restoreStagedFiles(written);
            const rolledBack = restoreErrors.length === 0 && written.length > 0;
            return {
                ok: false,
                conflict: true,
                rolledBack,
                ...(restoreErrors.length ? { rollbackErrors: restoreErrors } : {}),
                failedFile: f.rel,
                error: `${casErr}${written.length ? `; rolled back ${Math.max(0, written.length - restoreErrors.length)}/${plural(written.length, "file")}.` : ""}${restoreErrors.length ? ` Restore errors: ${restoreErrors.join("; ")}` : ""}`,
            };
        }
        try {
            writeFn(f.abs, f.afterText, { mode: f.originalMode });
            written.push(f);
        } catch (err) {
            const restoreErrors = restoreStagedFiles(written);
            const rolledBack = restoreErrors.length === 0;
            const msg = err instanceof Error ? err.message : String(err);
            return {
                ok: false,
                rolledBack,
                ...(restoreErrors.length ? { rollbackErrors: restoreErrors } : {}),
                failedFile: f.rel,
                error: `Write failed on ${f.rel} (${msg}); rolled back ${Math.max(0, written.length - restoreErrors.length)}/${plural(written.length, "file")}.${restoreErrors.length ? ` Restore errors: ${restoreErrors.join("; ")}` : ""}`,
            };
        }
    }
    return null;
}

async function refreshGraphBestEffort(absRoot, ctxDir, opts) {
    if (opts.noRefresh || !existsSync(ctxDir)) return null;
    try {
        await ensureFreshGraph(absRoot, { contextDir: ctxDir });
        return null;
    } catch (err) {
        return err instanceof Error ? err.message : String(err);
    }
}

function computePostEditIntervals(plans) {
    const asc = [...plans].sort(
        (a, b) =>
            a.pos - b.pos || (a.deleteCount === 0 ? 0 : 1) - (b.deleteCount === 0 ? 0 : 1) || a.opIndex - b.opIndex,
    );
    let delta = 0;
    const intervals = [];
    for (const p of asc) {
        const postStart = p.pos + 1 + delta;
        const postEnd =
            p.replacementLines.length > 0 ? postStart + p.replacementLines.length - 1 : Math.max(1, postStart);
        intervals.push([postStart, postEnd]);
        delta += p.replacementLines.length - p.deleteCount;
    }
    return intervals;
}

/**
 * Atomically apply a batch of patch operations across one or more files.
 * @param {object} [opts._writeFile] `@internal` fault-injection writer hook for tests.
 */
export async function applyMultiFilePatch(rootDir, ops, opts = {}) {
    if (!Array.isArray(ops) || ops.length === 0) {
        return { ok: false, rolledBack: false, error: "applyMultiFilePatch requires a non-empty ops array." };
    }

    const absRoot = resolve(rootDir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const ctxDir = contextDirFor(absRoot, opts.contextDir);
    const graph = opts.graph ?? loadGraphCached(ctxDir);

    const expanded = expandFindReplaceOps(ops);
    if (expanded.error) return { ok: false, rolledBack: false, error: expanded.error };
    const { stagedFiles, ...stageFailure } = await stagePatchOperations(absRoot, realRoot, graph, expanded.ops);
    if (stageFailure.error) return { ok: false, rolledBack: false, ...stageFailure };

    const { fileSummaries, opSummaries, error: diffError } = buildStagedPatchDiffs(stagedFiles);
    if (diffError) return { ok: false, rolledBack: false, error: diffError };

    if (!opts.skipSyntaxGuard) {
        const syntaxRejection = await verifyPatchSyntaxGuards(stagedFiles);
        if (syntaxRejection) return syntaxRejection;
    }

    if (opts.dryRun) {
        return {
            ok: true,
            dryRun: true,
            rolledBack: false,
            filesChanged: stagedFiles.length,
            files: fileSummaries,
            ops: opSummaries,
        };
    }

    const writeFn = typeof opts._writeFile === "function" ? opts._writeFile : writeFileAtomic;
    const extra = { files: fileSummaries };
    const written = await writeWithLspGuard(absRoot, stagedFiles, opts, extra, () =>
        commitStagedFiles(stagedFiles, writeFn),
    );
    if (written.failure) return written.failure;
    const { lspDiagnostics } = written;
    const { failure, testResult, refreshWarning } = await refreshAndTest(absRoot, ctxDir, stagedFiles, opts, extra);
    if (failure) return failure;

    return {
        ok: true,
        dryRun: false,
        rolledBack: false,
        filesChanged: stagedFiles.length,
        files: fileSummaries,
        ops: opSummaries,
        ...(lspDiagnostics.length > 0 ? { lspDiagnostics } : {}),
        ...(testResult ? { testResult } : {}),
        ...(refreshWarning ? { refreshWarning } : {}),
    };
}
