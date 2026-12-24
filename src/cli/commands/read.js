/**
 * Unified `read` / `view`, `skeleton`, and `ask` CLI command handlers (`src/cli/commands/read.js`).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { loadSessionStoreHelpers, parseNonNegIntOption } from "./context.js";
import { resolveModuleIndexPath, toPosixPath } from "../../util/paths.js";
import { parseSpanSpec } from "../../util/spans.js";
import { truncateFenceSafeBytes } from "../../util/truncate.js";

function mapCwdRelativeTarget(ctx, rootDir, rawTarget, isSpan) {
    const absRoot = resolve(rootDir), absCwd = resolve(ctx.cwd || absRoot);
    const cwdRel = toPosixPath(relative(absRoot, absCwd)).replace(/^\.\//, "").replace(/\/+$/, "");
    if (!cwdRel || cwdRel === "." || cwdRel === ".." || cwdRel.startsWith("../") || isAbsolute(cwdRel)) return rawTarget;
    const raw = String(rawTarget ?? "");
    const parsed = isSpan ? parseSpanSpec(raw) : null;
    const filePart = parsed?.file || raw;
    if (!filePart || isAbsolute(filePart)) return rawTarget;
    const normFile = toPosixPath(filePart).replace(/^\.\//, "");
    if (normFile === cwdRel || normFile.startsWith(`${cwdRel}/`)) return rawTarget;
    const suffix = raw.slice(filePart.length);
    const hasFile = (base, p) => {
        try { return existsSync(resolve(base, p)) && statSync(resolve(base, p)).isFile(); } catch { return false; }
    };
    const cwdExact = hasFile(absCwd, normFile) ? normFile : resolveModuleIndexPath(normFile, (c) => hasFile(absCwd, c));
    if (!cwdExact) return rawTarget;
    return `${cwdRel}/${cwdExact}${suffix}`;
}

async function extractOnDiskSkeleton(ctx, rootDir, rawFile) {
    const absRoot = resolve(rootDir), absCwd = resolve(ctx.cwd || absRoot);
    const clean = toPosixPath(String(rawFile ?? "")).replace(/^\.\//, "");
    const hasFile = (base, p) => { try { return existsSync(resolve(base, p)) && statSync(resolve(base, p)).isFile(); } catch { return false; } };
    const absCand = [absCwd, absRoot].map((base) => {
        const hit = hasFile(base, clean) ? clean : resolveModuleIndexPath(clean, (c) => hasFile(base, c));
        return hit ? resolve(base, hit) : null;
    }).find(Boolean);
    if (!absCand) return null;
    try {
        const { extractFile } = await import("../../graph/extract.js");
        const relDisplay = toPosixPath(relative(absCwd, absCand)).replace(/^\.\//, "");
        const extracted = extractFile(readFileSync(absCand, "utf8"), relDisplay);
        const defs = (extracted?.nodes ?? []).filter((n) => n.kind !== "file" && n.name);
        return defs.length ? {
            file: relDisplay,
            entries: defs.map((n) => ({ file: relDisplay, name: n.name, kind: n.kind, span: n.span, exported: Boolean(n.exported), signature: n.signature, summary: n.summary?.split("\n")[0].trim() || undefined })),
        } : null;
    } catch { return null; }
}

let cachedAskMod = null;
const loadAskMod = async () => (cachedAskMod ??= await import("../../ask/ask.js"));

function splitAskQueries(rawList) {
    return rawList.flatMap((q) => {
        const str = String(q).trim();
        if (!str.includes(";")) return [str];
        const parts = str.split(";").map((s) => s.trim()).filter(Boolean);
        return parts.length >= 2 && parts.every((p) => p.split(/\s+/).length >= 2) ? parts : [str];
    });
}

function semanticOpts(opts) {
    return {
        ...(opts.semantic ? { semantic: true } : {}),
        ...(opts.semanticModel ? { semanticModel: opts.semanticModel } : {}),
        ...(opts.semanticEndpoint ? { semanticEndpoint: opts.semanticEndpoint } : {}),
    };
}

export async function executeAskAction(ctx, queriesArg, opts) {
    const { rawList, dirArg } = ctx.splitTrailingDir(queriesArg, { requirePlexerDir: false });
    const queries = splitAskQueries(rawList);
    const dir = ctx.queryRoot(dirArg), askGlobalDir = ctx.getGlobalDir();
    await ctx.refreshBefore(dir, opts, { bounded: true });
    const limitOpt = parseNonNegIntOption(opts.limit, "--limit", ctx, 1);
    const useSource = opts.full ? true : opts.source !== false;
    const inOpt = Array.isArray(opts.in) && opts.in.length === 1 ? opts.in[0] : opts.in;
    const sem = semanticOpts(opts);

    if ((await import("../../context/workspace-path.js")).readWorkspaceMeta(dir, askGlobalDir)) {
        const { runWorkspaceAsk } = await import("../../workspace/workspace-cli.js");
        const sessionId = ctx.getSessionId();
        const { readEngineSession, saveAgyContext } = await loadSessionStoreHelpers(dir);
        const agyState = !opts.full && sessionId && !opts.json ? readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache }) : null;
        if (opts.json && queries.length > 1) {
            const { federateAsk } = await import("../../workspace/workspace.js");
            const out = [];
            try {
                for (const query of queries) {
                    out.push(federateAsk(dir, askGlobalDir, query, {
                        limit: limitOpt, source: useSource, full: opts.full, in: inOpt, graphRank: opts.graphRank, ...sem,
                    }));
                }
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                ctx.outLine(JSON.stringify({ error: msg }, null, 2));
                ctx.exit(1);
                return;
            }
            ctx.outLine(JSON.stringify(out, null, 2));
            return;
        }
        await ctx.runExternal(() => {
            for (const query of queries) {
                runWorkspaceAsk(dir, askGlobalDir, query, {
                    limit: limitOpt, source: useSource, full: opts.full, in: inOpt, graphRank: opts.graphRank, json: opts.json, ...sem, seenSpans: agyState?.seenSpans ?? null,
                });
            }
        });
        if (agyState && sessionId) saveAgyContext(sessionId, agyState, { sessionCache: ctx.io.sessionCache });
        return;
    }

    const askMod = await loadAskMod();
    const askFn = opts.semantic && typeof askMod.askAsync === "function" ? askMod.askAsync : askMod.ask;
    const perQueryLimit = limitOpt ?? (queries.length > 1 ? 3 : undefined);
    const seenPointers = queries.length > 1 ? new Set() : undefined;
    const results = [];
    try {
        for (const q of queries) {
            results.push(await askFn(dir, q, {
                limit: perQueryLimit, source: useSource, full: opts.full, in: inOpt, graphRank: opts.graphRank, ...sem,
                seenPointers, maxHitsToInline: queries.length > 1 ? 1 : undefined,
                maxSourceBytes: queries.length > 1 ? (opts.full ? 2800 : Math.max(950, Math.min(2100, Math.floor(7200 / queries.length)))) : undefined,
                contextDir: askGlobalDir,
            }));
        }
    } catch (err) { ctx.errLine(`✗ ${err instanceof Error ? err.message : String(err)}`); ctx.exit(1); return; }

    if (opts.json) return ctx.outLine(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
    const sessionId = ctx.getSessionId();
    let renderResults = results, commitSeen;
    if (sessionId) {
        const [{ readEngineSession, saveAgyContext }, { applySeenSpansFilter, recordRetrievalSpans }] = await Promise.all([loadSessionStoreHelpers(dir), import("../../util/spans.js")]);
        const agyState = readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache });
        const hadSeenSpans = Boolean(agyState.seenSpans && typeof agyState.seenSpans === "object");
        const seen = hadSeenSpans ? agyState.seenSpans : {};
        // Deduplicate within a query list without committing excerpts the budget may drop.
        const pending = queries.length > 1 && !opts.full ? { ...seen } : seen;
        let spansChanged = !hadSeenSpans;
        renderResults = results.map((r) => {
            const { ask: filtered } = !opts.full ? applySeenSpansFilter(r, pending) : { ask: r };
            if (recordRetrievalSpans(pending, r)) spansChanged = true;
            return filtered;
        });
        if (spansChanged) commitSeen = (kept) => {
            if (kept < results.length) {
                for (let i = 0; i < kept; i++) recordRetrievalSpans(seen, results[i]);
                agyState.seenSpans = seen;
            } else agyState.seenSpans = pending;
            saveAgyContext(sessionId, agyState, { sessionCache: ctx.io.sessionCache });
        };
    }
    const rendered = renderResults.map((r) => askMod.formatAsk(r).trimEnd());
    let kept = rendered.length;
    if (queries.length > 1 && !opts.full) {
        let bytes = rendered.reduce((sum, text) => sum + Buffer.byteLength(text) + 2, -2);
        while (kept > 1 && bytes > 7800) {
            const i = --kept;
            bytes -= Buffer.byteLength(rendered[i]);
            for (const h of renderResults[i].hits ?? []) delete h.code;
            rendered[i] = askMod.formatAsk(renderResults[i]).trimEnd();
            bytes += Buffer.byteLength(rendered[i]);
        }
    }
    commitSeen?.(kept);
    ctx.writeOut(`${rendered.join("\n\n")}\n`);
}

function formatBatchedSkeletons(rawResults, formatSkeleton) {
    const results = rawResults.flatMap((r) =>
        Array.isArray(r.files) && r.files.length > 1
            ? r.files.map((f) => ({ file: f, entries: (r.entries ?? []).filter((e) => e.file === f), isDirExpanded: true }))
            : [{ ...r, isDirExpanded: false }],
    );
    let blocks = results.map((r) => formatSkeleton(r).trimEnd());
    if (Buffer.byteLength(blocks.join("\n\n"), "utf8") <= 7800) return `${blocks.join("\n\n")}\n`;
    blocks = results.map((r) => formatSkeleton(r, { compact: true }).trimEnd());
    if (Buffer.byteLength(blocks.join("\n\n"), "utf8") <= 7800) return `${blocks.join("\n\n")}\n`;
    const downgrade = [
        ...results.map((r, i) => (r.isDirExpanded ? i : -1)).filter((i) => i >= 0).reverse(),
        ...results.map((r, i) => (!r.isDirExpanded ? i : -1)).filter((i) => i >= 1).reverse(),
    ];
    for (const i of downgrade) {
        if (Buffer.byteLength(blocks.join("\n\n"), "utf8") <= 7800) break;
        blocks[i] = formatSkeleton(results[i], { summaryOnly: true }).trimEnd();
    }
    if (Buffer.byteLength(blocks.join("\n\n"), "utf8") > 7800) {
        let dropped = 0;
        for (let i = results.length - 1; i >= 0; i--) {
            if (!results[i].isDirExpanded) continue;
            if (Buffer.byteLength(blocks.filter(Boolean).join("\n\n"), "utf8") <= 7600) break;
            blocks[i] = null; dropped++;
        }
        const kept = blocks.filter(Boolean);
        if (dropped > 0) kept.push(`… (+${dropped} more files — narrow directory or run \`plexer skeleton <file>\`)`);
        return `${kept.join("\n\n")}\n`;
    }
    return `${blocks.join("\n\n")}\n`;
}

export async function executeSkeletonAction(ctx, filesArg, opts) {
    const { rawList, dirArg } = ctx.splitTrailingDir(filesArg);
    const files = rawList.flatMap((f) => String(f).split(",").map((x) => x.trim()).filter(Boolean));
    const dir = ctx.queryRoot(dirArg), globalDir = ctx.getGlobalDir();
    const mappedFiles = files.map((f) => mapCwdRelativeTarget(ctx, dir, f, false));
    const limit = parseNonNegIntOption(opts.limit, "--limit", ctx, 1);
    await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: mappedFiles });
    const [{ skeleton, formatSkeleton }, { readWorkspaceMeta }] = await Promise.all([import("../../ask/skeleton.js"), import("../../context/workspace-path.js")]);
    const skelOpts = { allMatches: Boolean(opts.allMatches), contextDir: globalDir };
    const isWs = Boolean(readWorkspaceMeta(dir, globalDir));
    const federateSkeleton = isWs ? (await import("../../workspace/workspace.js")).federateSkeleton : null;
    const runOne = isWs ? (f) => federateSkeleton(dir, globalDir, f, skelOpts) : (f) => skeleton(dir, f, skelOpts);
    const cap = (r) => (limit && !opts.full && Array.isArray(r?.entries) && r.entries.length > limit ? { ...r, entries: r.entries.slice(0, limit), truncated: true } : r);
    const results = [];
    for (let i = 0; i < mappedFiles.length; i++) {
        let res = runOne(mappedFiles[i]);
        if (!res?.entries?.length && (res?.note || res?.error)) {
            const diskFallback = await extractOnDiskSkeleton(ctx, dir, files[i]);
            if (diskFallback) res = diskFallback;
        }
        results.push(cap(res));
    }
    if (opts.json) ctx.outLine(JSON.stringify(files.length === 1 ? results[0] : results, null, 2));
    else if (files.length === 1 && !(Array.isArray(results[0].files) && results[0].files.length > 1 && !opts.allMatches)) ctx.writeOut(formatSkeleton(results[0]));
    else ctx.writeOut(formatBatchedSkeletons(results, formatSkeleton));
    if (results.every((r) => !r.entries?.length && (r.note || r.error))) ctx.exit(1);
}

async function recordReadSeenSpans(sessionId, r, rendered, agyPipeCap, ctx, dir, snapshotState = null) {
    if (!sessionId || !Array.isArray(r?.blocks)) return;
    const [{ readEngineSession, saveAgyContext }, { mergeSpan }] = await Promise.all([loadSessionStoreHelpers(dir), import("../../util/spans.js")]);
    const st = readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache });
    st.seenSpans = st.seenSpans && typeof st.seenSpans === "object" ? st.seenSpans : {};
    const overPipe = agyPipeCap && rendered && Buffer.byteLength(rendered, "utf8") > 9500;
    let touched = false;
    if (snapshotState?.readSnapshots) {
        st.readSnapshots = snapshotState.readSnapshots;
        if (typeof snapshotState.readTurn === "number") st.readTurn = snapshotState.readTurn;
        touched = true;
    }
    if (!overPipe) {
        for (const blk of r.blocks) {
            if (!blk?.error && !blk.alreadySeen && blk.file && blk.startLine && blk.endLine) { mergeSpan(st.seenSpans, blk.file, blk.startLine, blk.endLine); touched = true; }
        }
    } else {
        const first = r.blocks.find((b) => b && !b.error && !b.alreadySeen && b.file && b.code);
        if (first) {
            let bytes = Buffer.byteLength(`${first.file}:${first.span} (of ${first.totalLines} lines)\n\`\`\`\n`, "utf8"), safeEnd = first.startLine - 1;
            for (const ln of String(first.code).split("\n")) {
                const lb = Buffer.byteLength(ln, "utf8") + 1;
                if (bytes + lb > 4200) break;
                const m = /^L?(\d+):/.exec(ln);
                if (m) safeEnd = Number(m[1]);
                bytes += lb;
            }
            if (safeEnd >= first.startLine) { mergeSpan(st.seenSpans, first.file, first.startLine, safeEnd); touched = true; }
        }
    }
    if (touched) saveAgyContext(sessionId, st, { sessionCache: ctx.io.sessionCache });
}

function buildFoldArgsFromSpans(spansArg, opts) {
    const tokens = (Array.isArray(spansArg) ? spansArg : [spansArg]).map(String).filter(Boolean);
    const parsedFirst = parseSpanSpec(tokens[0] || "");
    const fileArg = parsedFirst?.file || tokens[0] || "";
    const lineRanges = [...(Array.isArray(opts.lines) ? opts.lines : (opts.lines ? [opts.lines] : []))];
    const focus = [...(Array.isArray(opts.focus) ? opts.focus : (opts.focus ? [opts.focus] : []))];
    if (parsedFirst?.hasExplicitRange) lineRanges.push(`L${parsedFirst.start}-L${parsedFirst.end}`);
    else if (parsedFirst?.symbol) focus.push(parsedFirst.symbol);
    for (const tok of tokens.slice(1)) {
        const p = parseSpanSpec(tok);
        if (p?.hasExplicitRange && p.file === fileArg) lineRanges.push(`L${p.start}-L${p.end}`);
        else if (p?.symbol && (p.file === fileArg || !p.file)) focus.push(p.symbol);
        else if (!tok.includes(":") && !tok.includes("/")) focus.push(tok);
    }
    return { fileArg, focus, lineRanges };
}

async function executeFoldedView(ctx, spansArg, opts, maxBytes) {
    const { rawList, dirArg } = ctx.splitTrailingDir(spansArg);
    const dir = ctx.queryRoot(dirArg), globalDir = ctx.getGlobalDir();
    const { fileArg, focus, lineRanges } = buildFoldArgsFromSpans(rawList, opts);
    await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: fileArg ? [fileArg] : [] });
    const r = (await import("../../ask/fold.js")).buildFoldedFileView(dir, fileArg, { contextDir: globalDir, focus, lines: lineRanges.length ? lineRanges : undefined });
    if (r.error) { ctx.errLine(r.error); ctx.exit(1); return; }
    if (opts.json) return ctx.outLine(JSON.stringify(r, null, 2));
    const rendered = maxBytes ? truncateFenceSafeBytes(r.text, maxBytes - 1, { footer: "… [truncated]" }) : r.text;
    ctx.outLine(rendered);
    if (rendered !== r.text || (ctx.io.antigravityPipeCap && r.renderedBytes + 1 > 9500)) return;
    const sessionId = ctx.getSessionId();
    if (sessionId && r.expandedRanges?.length) {
        try {
            const [{ readEngineSession, saveAgyContext }, { mergeSpan }] = await Promise.all([loadSessionStoreHelpers(dir), import("../../util/spans.js")]);
            const st = readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache });
            if (st) {
                st.seenSpans = st.seenSpans && typeof st.seenSpans === "object" ? st.seenSpans : {};
                for (const [s, e] of r.expandedRanges) mergeSpan(st.seenSpans, r.file, s, e);
                saveAgyContext(sessionId, st, { sessionCache: ctx.io.sessionCache });
            }
        } catch { /* non-fatal */ }
    }
}

function shouldRouteToFoldedView(spansArg, opts, isViewAlias) {
    if (opts.fold) return true;
    if (!isViewAlias || opts.full) return false;
    const tokens = (Array.isArray(spansArg) ? spansArg : [spansArg]).map(String).filter(Boolean);
    if (tokens.length === 0) return true;
    const first = parseSpanSpec(tokens[0]);
    return !(first?.hasExplicitRange || first?.symbol);
}

export async function executeReadOrViewAction(ctx, spansArg, opts, isViewAlias = false) {
    const firstRaw = (Array.isArray(spansArg) ? spansArg : [spansArg]).map(String).filter(Boolean)[0] || "";
    const parsedFirst = parseSpanSpec(firstRaw);
    const spillCandidate = parsedFirst?.file || firstRaw;
    if (opts.query || opts.section || spillCandidate.includes("plexer-exec-logs-")) {
        const { isExecSpillPath, querySpillFile } = await import("../../exec/smart-digest.js");
        if (isExecSpillPath(spillCandidate)) {
            const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 128) ?? 6000;
            const rangeMatch = parsedFirst?.hasExplicitRange ? String(firstRaw).match(/:L?(\d+)(?:-L?(\d+))?$/) : null;
            const startLine = rangeMatch ? Number(rangeMatch[1]) : null;
            const endLine = rangeMatch && rangeMatch[2] ? Number(rangeMatch[2]) : (startLine ? startLine + 120 : null);
            const res = querySpillFile(spillCandidate, { query: opts.query || null, section: opts.section || null, startLine, endLine, maxBytes });
            if (opts.json) { ctx.outLine(JSON.stringify(res, null, 2)); if (!res.ok) ctx.exit(1); return; }
            if (!res.ok) { ctx.errLine(`✗ ${res.error || "spill query failed"}`); ctx.exit(1); return; }
            ctx.outLine(res.text);
            return;
        }
        if (opts.query || opts.section) {
            ctx.errLine(`✗ --query/--section only applies to plexer exec spill log files (got "${spillCandidate}")`);
            ctx.exit(1);
            return;
        }
    }
    if (opts.skeleton) {
        const files = (Array.isArray(spansArg) ? spansArg : [spansArg]).flatMap((s) => String(s).split(",")).map((s) => parseSpanSpec(s)?.file || s.trim()).filter(Boolean);
        return executeSkeletonAction(ctx, files, opts);
    }
    const limit = parseNonNegIntOption(opts.limit, "--limit", ctx, 1);
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 128) ?? (ctx.io.batchMaxBytes || undefined);
    if (shouldRouteToFoldedView(spansArg, opts, isViewAlias)) return executeFoldedView(ctx, spansArg, opts, maxBytes);

    let { rawList, dirArg } = ctx.splitTrailingDir(spansArg);
    if (!opts.fold && Array.isArray(opts.lines) && opts.lines.length > 0) {
        if (rawList.length > 1) {
            ctx.errLine("✗ --lines requires a single file target when not using --fold");
            ctx.exit(1);
            return;
        }
        if (rawList.length === 1 && !parseSpanSpec(rawList[0])?.hasExplicitRange) {
            rawList = opts.lines.map((rng) => `${rawList[0]}:${String(rng).trim()}`);
        }
    }
    const dir = ctx.queryRoot(dirArg), globalDir = ctx.getGlobalDir();
    rawList = rawList.map((sp) => mapCwdRelativeTarget(ctx, dir, sp, true));
    const [{ canFastSliceExplicitSpans, readSpans, formatReadSpans }, { readWorkspaceMeta }] = await Promise.all([
        import("../../ask/read-spans.js"), import("../../context/workspace-path.js"),
    ]);
    const isWs = Boolean(readWorkspaceMeta(dir, globalDir));
    if (isWs || opts.callers || !canFastSliceExplicitSpans(dir, rawList)) await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: rawList });
    const agyPipeCap = Boolean(ctx.io.antigravityPipeCap);
    const sessionId = ctx.getSessionId();
    let sessionState = null, readSnapshots = null, sessionTurn = null, maxTurnGap = undefined;
    if (sessionId) {
        try {
            const { readEngineSession } = await loadSessionStoreHelpers(dir);
            sessionState = readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache });
            if (sessionState && typeof sessionState === "object") {
                sessionState.readSnapshots = sessionState.readSnapshots && typeof sessionState.readSnapshots === "object" ? sessionState.readSnapshots : {};
                readSnapshots = sessionState.readSnapshots;
                const promptTurn = Number(sessionState.promptTurnCount);
                if (Number.isFinite(promptTurn) && promptTurn > 0) {
                    sessionTurn = promptTurn;
                } else {
                    sessionTurn = (Number(sessionState.readTurn) || 0) + 1;
                    sessionState.readTurn = sessionTurn;
                    maxTurnGap = 32;
                }
            }
        } catch { /* non-fatal */ }
    }
    const allowSeenStub = !opts.full && !opts.json && Boolean(sessionState?.seenSpans) && (Boolean(ctx.io.inBatch) || rawList.length >= 2);
    const readOpts = {
        full: Boolean(opts.full), callers: Boolean(opts.callers),
        ...(opts.hashes ? { hashes: true } : {}),
        ...(allowSeenStub ? { seenSpans: sessionState.seenSpans, seenMtimes: sessionState.seenMtimes, seenVersions: sessionState.seenVersions, allowSeenStub: true } : {}),
        ...(readSnapshots ? { readSnapshots, sessionTurn, ...(maxTurnGap !== undefined ? { maxTurnGap } : {}) } : {}),
        ...(limit !== undefined ? { limit } : {}), ...(maxBytes !== undefined ? { maxBytes } : {}), antigravityPipeCap: agyPipeCap,
    };
    const r = isWs
        ? (await import("../../workspace/workspace.js")).federateRead(dir, globalDir, rawList, readOpts)
        : readSpans(dir, rawList, { contextDir: globalDir, ...readOpts });
    const rendered = opts.json ? "" : formatReadSpans(r);
    await recordReadSeenSpans(sessionId, r, rendered, agyPipeCap, ctx, dir, readSnapshots ? { readSnapshots, readTurn: sessionTurn } : null);
    if (opts.json) ctx.outLine(JSON.stringify(r, null, 2));
    else ctx.writeOut(rendered);
    if (r.blocks.every((b) => b.error)) ctx.exit(1);
}
