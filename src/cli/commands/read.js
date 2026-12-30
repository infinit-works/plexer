import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { capCliTextOutput } from "../argv.js";
import { getBatchContext } from "../batch.js";
import { loadSessionStoreHelpers, parseNonNegIntOption } from "./context.js";
import { tryRealpath } from "../../util/fs.js";
import { resolveModuleIndexPath, toPosixPath } from "../../util/paths.js";
import { readSourceFileCached } from "../../util/read-cache.js";
import { isSpanCovered, parseSpanSpec, resolveSafeRepoFile } from "../../util/spans.js";
import { BATCH_MAX_BYTES, truncateFenceSafeBytes } from "../../util/truncate.js";

const spanTokens = (spansArg) => (Array.isArray(spansArg) ? spansArg : [spansArg]).map(String).filter(Boolean);

function hasFile(base, p) {
    try {
        return statSync(resolve(base, p)).isFile();
    } catch {
        return false;
    }
}

function mapCwdRelativeTarget(ctx, rootDir, rawTarget, isSpan) {
    const absRoot = resolve(rootDir),
        absCwd = resolve(ctx.cwd || absRoot);
    const cwdRel = toPosixPath(relative(absRoot, absCwd)).replace(/^\.\//, "").replace(/\/+$/, "");
    if (!cwdRel || cwdRel === "." || cwdRel === ".." || cwdRel.startsWith("../") || isAbsolute(cwdRel))
        return rawTarget;
    const raw = String(rawTarget ?? "");
    const rawClean = raw.replace(/^\.\//, "");
    const parsed = isSpan ? parseSpanSpec(raw) : null;
    const filePart = parsed?.file || rawClean;
    if (!filePart || isAbsolute(filePart)) return rawTarget;
    const normFile = toPosixPath(filePart).replace(/^\.\//, "");
    if (normFile === cwdRel || normFile.startsWith(`${cwdRel}/`)) return rawTarget;
    const suffix = toPosixPath(rawClean).startsWith(normFile) ? rawClean.slice(normFile.length) : "";
    const cwdExact = hasFile(absCwd, normFile) ? normFile : resolveModuleIndexPath(normFile, (c) => hasFile(absCwd, c));
    if (!cwdExact) return rawTarget;
    return `${cwdRel}/${cwdExact}${suffix}`;
}

async function extractOnDiskSkeleton(ctx, rootDir, rawFile) {
    const absRoot = resolve(rootDir),
        absCwd = resolve(ctx.cwd || absRoot);
    const clean = toPosixPath(String(rawFile ?? "")).replace(/^\.\//, "");
    const absCand = [absCwd, absRoot]
        .map((base) => {
            const hit = hasFile(base, clean) ? clean : resolveModuleIndexPath(clean, (c) => hasFile(base, c));
            return hit ? resolve(base, hit) : null;
        })
        .find(Boolean);
    if (!absCand) return null;
    try {
        const { extractFile } = await import("../../graph/extract.js");
        const relDisplay = toPosixPath(relative(absCwd, absCand)).replace(/^\.\//, "");
        const extracted = extractFile(readFileSync(absCand, "utf8"), relDisplay);
        const defs = (extracted?.nodes ?? []).filter((n) => n.kind !== "file" && n.name);
        return defs.length
            ? {
                  file: relDisplay,
                  entries: defs.map((n) => ({
                      file: relDisplay,
                      name: n.name,
                      kind: n.kind,
                      span: n.span,
                      exported: Boolean(n.exported),
                      signature: n.signature,
                      summary: n.summary?.split("\n")[0].trim() || undefined,
                  })),
              }
            : null;
    } catch {
        return null;
    }
}

function formatBatchedSkeletons(rawResults, formatSkeleton) {
    const results = rawResults.flatMap((r) =>
        Array.isArray(r.files) && r.files.length > 1
            ? r.files.map((f) => ({
                  file: f,
                  entries: (r.entries ?? []).filter((e) => e.file === f),
                  isDirExpanded: true,
              }))
            : [{ ...r, isDirExpanded: false }],
    );
    let blocks = results.map((r) => formatSkeleton(r).trimEnd());
    if (Buffer.byteLength(blocks.join("\n\n"), "utf8") <= 7800) return `${blocks.join("\n\n")}\n`;
    blocks = results.map((r) => formatSkeleton(r, { compact: true }).trimEnd());
    if (Buffer.byteLength(blocks.join("\n\n"), "utf8") <= 7800) return `${blocks.join("\n\n")}\n`;
    const downgrade = [
        ...results
            .map((r, i) => (r.isDirExpanded ? i : -1))
            .filter((i) => i >= 0)
            .reverse(),
        ...results
            .map((r, i) => (!r.isDirExpanded ? i : -1))
            .filter((i) => i >= 1)
            .reverse(),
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
            blocks[i] = null;
            dropped++;
        }
        const kept = blocks.filter(Boolean);
        if (dropped > 0)
            kept.push(`… (+${dropped} more files — narrow directory or run \`plexer read --skeleton <file>\`)`);
        return `${kept.join("\n\n")}\n`;
    }
    return `${blocks.join("\n\n")}\n`;
}

function parseSkeletonLimits(ctx, opts) {
    const limitOpt = parseNonNegIntOption(opts.limit, "--limit", ctx, 1);
    const maxLinesOpt = parseNonNegIntOption(opts.maxLines, "--max-lines", ctx, 1);
    const maxBytesOpt = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 128);
    if (
        (opts.limit !== undefined && limitOpt === undefined) ||
        (opts.maxLines !== undefined && maxLinesOpt === undefined) ||
        (opts.maxBytes !== undefined && maxBytesOpt === undefined)
    )
        return null;
    const limit =
        limitOpt !== undefined && maxLinesOpt !== undefined
            ? Math.min(limitOpt, maxLinesOpt)
            : (limitOpt ?? maxLinesOpt);
    return { limit, maxLinesOpt, maxBytesOpt };
}

async function printSkeletons(ctx, filesArg, opts) {
    const { rawList, dirArg } = ctx.splitTrailingDir(filesArg);
    const files = rawList.flatMap((f) =>
        String(f)
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean),
    );
    const dir = ctx.queryRoot(dirArg),
        globalDir = ctx.getGlobalDir();
    const mappedFiles = files.map((f) => mapCwdRelativeTarget(ctx, dir, f, false));
    const parsedLimits = parseSkeletonLimits(ctx, opts);
    if (!parsedLimits) return;
    const { limit, maxLinesOpt, maxBytesOpt } = parsedLimits;
    await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: mappedFiles });
    const [{ skeleton, formatSkeleton }, { readWorkspaceMeta }] = await Promise.all([
        import("../../ask/skeleton.js"),
        import("../../context/workspace-path.js"),
    ]);
    const skelOpts = { contextDir: globalDir };
    const isWs = Boolean(readWorkspaceMeta(dir, globalDir));
    const federateSkeleton = isWs ? (await import("../../workspace/workspace.js")).federateSkeleton : null;
    const runOne = isWs ? (f) => federateSkeleton(dir, globalDir, f, skelOpts) : (f) => skeleton(dir, f, skelOpts);
    const cap = (r) =>
        limit && !opts.full && Array.isArray(r?.entries) && r.entries.length > limit
            ? { ...r, entries: r.entries.slice(0, limit), truncated: true }
            : r;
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
    else {
        const rendered =
            files.length === 1 && !(Array.isArray(results[0].files) && results[0].files.length > 1)
                ? formatSkeleton(results[0])
                : formatBatchedSkeletons(results, formatSkeleton);
        ctx.writeOut(
            maxBytesOpt !== undefined || maxLinesOpt !== undefined
                ? capCliTextOutput(rendered, { maxLines: maxLinesOpt, maxBytes: maxBytesOpt })
                : rendered,
        );
    }
    if (results.every((r) => !r.entries?.length && (r.note || r.error))) ctx.exit(1);
}

function recordBlocksUnderPipeCap(blocks, st, dir, mergeSpan, stampSeenMtime) {
    const first = blocks.find((b) => b && !b.error && !b.alreadySeen && b.file && b.code);
    if (!first) return false;
    let bytes = Buffer.byteLength(`${first.file}:${first.span} (of ${first.totalLines} lines)\n\`\`\`\n`, "utf8"),
        safeEnd = first.startLine - 1;
    for (const ln of String(first.code).split("\n")) {
        const lb = Buffer.byteLength(ln, "utf8") + 1;
        if (bytes + lb > 4200) break;
        const m = /^L?(\d+)(?:#[0-9a-f]{2})?[:|]/.exec(ln);
        if (m) safeEnd = Number(m[1]);
        bytes += lb;
    }
    if (safeEnd < first.startLine) return false;
    mergeSpan(st.seenSpans, first.file, first.startLine, safeEnd);
    stampSeenMtime(st, first.file, [dir]);
    return true;
}

async function recordReadSeenSpans(ctx, dir, r, rendered, history) {
    const sessionId = ctx.getSessionId();
    if (!sessionId || !Array.isArray(r?.blocks)) return;
    const [{ readEngineSession, saveAgyContext }, { mergeSpan, stampSeenMtime }] = await Promise.all([
        loadSessionStoreHelpers(dir),
        import("../../util/spans.js"),
    ]);
    const st = readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache });
    st.seenSpans = st.seenSpans && typeof st.seenSpans === "object" ? st.seenSpans : {};
    const overPipe = ctx.io.antigravityPipeCap && rendered && Buffer.byteLength(rendered, "utf8") > 9500;
    let touched = false;
    if (history) {
        st.readSnapshots = history.state.readSnapshots;
        st.readTurn = history.turn.sessionTurn;
        touched = true;
    }
    if (overPipe) {
        if (recordBlocksUnderPipeCap(r.blocks, st, dir, mergeSpan, stampSeenMtime)) touched = true;
    } else {
        for (const blk of r.blocks) {
            if (!blk?.error && !blk.alreadySeen && blk.file && blk.startLine && blk.endLine) {
                mergeSpan(st.seenSpans, blk.file, blk.startLine, blk.endLine);
                stampSeenMtime(st, blk.file, [dir]);
                touched = true;
            }
        }
    }
    if (touched) saveAgyContext(sessionId, st, { sessionCache: ctx.io.sessionCache });
}

function buildFoldGroupsFromSpans(ctx, dir, spansArg, opts) {
    const tokens = spanTokens(spansArg);
    const sharedLines = [...(Array.isArray(opts.lines) ? opts.lines : opts.lines ? [opts.lines] : [])];
    const sharedFocus = [...(Array.isArray(opts.focus) ? opts.focus : opts.focus ? [opts.focus] : [])];
    if (tokens.length === 0) return [{ fileArg: "", focus: sharedFocus, lineRanges: sharedLines }];

    const groups = [];
    const byFile = new Map();
    const looksLikeFileToken = (tok, parsed) =>
        Boolean(parsed?.hasExplicitRange || parsed?.symbol) ||
        tok.includes("/") ||
        tok.includes("\\") ||
        /\.[a-z0-9]{1,8}$/i.test(tok) ||
        hasFile(dir, tok) ||
        hasFile(ctx.cwd || dir, tok);

    const addGroup = (rawFile) => {
        const mapped = mapCwdRelativeTarget(ctx, dir, rawFile, false);
        let entry = byFile.get(mapped);
        if (!entry) {
            entry = { fileArg: mapped, focus: [...sharedFocus], lineRanges: [...sharedLines] };
            byFile.set(mapped, entry);
            groups.push(entry);
        }
        return entry;
    };

    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        const p = parseSpanSpec(tok);
        if (i === 0 || looksLikeFileToken(tok, p)) {
            const entry = addGroup(p?.file || tok);
            if (p?.hasExplicitRange) entry.lineRanges.push(`L${p.start}-L${p.end}`);
            else if (p?.symbol) entry.focus.push(p.symbol);
        } else if (groups.length > 0) {
            groups[groups.length - 1].focus.push(tok);
        }
    }
    return groups;
}

async function recordFoldedSeenSpans(ctx, dir, results, wasTruncated, combinedBytes) {
    if (wasTruncated || (ctx.io.antigravityPipeCap && combinedBytes + 1 > 9500)) return;
    const sessionId = ctx.getSessionId();
    const expanded = results.filter(
        (r) => !r.error && !r.skipped && !r.truncated && r.file && r.expandedRanges?.length,
    );
    if (!sessionId || !expanded.length) return;
    try {
        const [{ readEngineSession, saveAgyContext }, { mergeSpan, stampSeenMtime }] = await Promise.all([
            loadSessionStoreHelpers(dir),
            import("../../util/spans.js"),
        ]);
        const st = readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache });
        if (st) {
            st.seenSpans = st.seenSpans && typeof st.seenSpans === "object" ? st.seenSpans : {};
            for (const r of expanded) {
                for (const [s, e] of r.expandedRanges) mergeSpan(st.seenSpans, r.file, s, e);
                stampSeenMtime(st, r.file, [dir]);
            }
            saveAgyContext(sessionId, st, { sessionCache: ctx.io.sessionCache });
        }
    } catch {
        /* non-fatal */
    }
}

async function executeFoldedView(ctx, spansArg, opts, maxBytes, maxLines) {
    const { rawList, dirArg } = ctx.splitTrailingDir(spansArg);
    const dir = ctx.queryRoot(dirArg),
        globalDir = ctx.getGlobalDir();
    const groups = buildFoldGroupsFromSpans(ctx, dir, rawList, opts);
    const targetPaths = groups.map((g) => g.fileArg).filter(Boolean);
    await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths });
    const { buildFoldedFileView } = await import("../../ask/fold.js");
    const groupCount = Math.max(1, groups.length);
    const sepOverhead = 2 * Math.max(0, groupCount - 1);
    const perMaxBytes = maxBytes ? Math.max(48, Math.floor((maxBytes - 1 - sepOverhead) / groupCount)) : undefined;
    const compactTargetBytes =
        ctx.io.inBatch && !opts.full && !opts.maxBytes
            ? Math.min(perMaxBytes ?? 4400, Math.max(2000, Math.floor(4600 / groupCount)))
            : undefined;
    const results = groups.map((g) =>
        buildFoldedFileView(dir, g.fileArg, {
            contextDir: globalDir,
            focus: g.focus,
            lines: g.lineRanges.length ? g.lineRanges : undefined,
            ...(perMaxBytes ? { maxBytes: perMaxBytes } : {}),
            ...(compactTargetBytes ? { compactTargetBytes } : {}),
        }),
    );
    if (results.every((r) => r.error)) {
        ctx.errLine(results[0].error);
        ctx.exit(1);
        return;
    }
    if (opts.json) return ctx.outLine(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
    const combinedText = results.map((r) => (r.error ? `✗ ${r.error}` : r.text)).join("\n\n");
    const combinedBytes = Buffer.byteLength(combinedText, "utf8");
    let rendered = maxBytes
        ? truncateFenceSafeBytes(combinedText, maxBytes - 1, { footer: "… [truncated]" })
        : combinedText;
    if (maxLines !== undefined) rendered = capCliTextOutput(rendered, { maxLines });
    ctx.outLine(rendered);
    await recordFoldedSeenSpans(ctx, dir, results, rendered !== combinedText, combinedBytes);
}

const BATCH_AUTO_FOLD_FOOTER = "(auto-folded in batch; use :Lx-Ly or --full for verbatim)";
const BATCH_AUTO_FOLD_FOOTER_BYTES = Buffer.byteLength(`\n${BATCH_AUTO_FOLD_FOOTER}`, "utf8");

function renderAutoFoldedViews(views, maxBytes) {
    const rawCombined = views.map((v) => `${v.text}\n${BATCH_AUTO_FOLD_FOOTER}`).join("\n\n");
    const combinedBytes = Buffer.byteLength(rawCombined, "utf8");
    if (!maxBytes || combinedBytes + 1 <= maxBytes) {
        return { rendered: rawCombined, wasTruncated: false, combinedBytes };
    }
    const bodyLimit = Math.max(48, maxBytes - 1 - BATCH_AUTO_FOLD_FOOTER_BYTES);
    const bodyOnly = views.map((v) => v.text).join("\n\n");
    const clippedBody = truncateFenceSafeBytes(bodyOnly, bodyLimit, { footer: "… [truncated]" });
    let rendered = `${clippedBody}\n${BATCH_AUTO_FOLD_FOOTER}`;
    if (Buffer.byteLength(rendered, "utf8") + 1 > maxBytes) {
        rendered = truncateFenceSafeBytes(rendered, maxBytes - 1, { footer: BATCH_AUTO_FOLD_FOOTER });
    }
    return { rendered, wasTruncated: true, combinedBytes };
}

function isCompactHashesRequested(opts) {
    return !opts.hashes && (Boolean(opts.compactHashes) || process.env.PLEXER_COMPACT_HASHES === "1");
}

function shouldRouteToFoldedView(spansArg, opts, isViewAlias) {
    if (opts.fold) return true;
    const compactHashes = isCompactHashesRequested(opts);
    if (
        Array.isArray(opts.focus) &&
        opts.focus.length > 0 &&
        !opts.full &&
        !opts.hashes &&
        !compactHashes &&
        !opts.json
    )
        return true;
    if (!isViewAlias || opts.full) return false;
    const tokens = spanTokens(spansArg);
    if (tokens.length === 0) return true;
    const first = parseSpanSpec(tokens[0]);
    return !(first?.hasExplicitRange || first?.symbol);
}

/** Answers from a saved log of `plexer exec`. Returns false when the target is another file. */
async function printSpill(ctx, firstRaw, opts) {
    const parsed = parseSpanSpec(firstRaw);
    const file = parsed?.file || firstRaw;
    const isSpillQuery = Boolean(opts.query || opts.section);
    if (!isSpillQuery && !file.includes("plexer-exec-logs-")) return false;
    const { isExecSpillPath, querySpillFile } = await import("../../exec/smart-digest.js");
    if (!isExecSpillPath(file)) {
        if (!isSpillQuery) return false;
        ctx.errLine(`✗ --query/--section only applies to plexer exec spill log files (got "${file}")`);
        ctx.exit(1);
        return true;
    }
    const maxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 128) ?? 6000;
    const maxLines = parseNonNegIntOption(opts.maxLines, "--max-lines", ctx, 1);
    if (opts.maxLines !== undefined && maxLines === undefined) return true;
    const range = parsed?.hasExplicitRange ? firstRaw.match(/:L?(\d+)(?:-L?(\d+))?$/) : null;
    const startLine = range ? Number(range[1]) : null;
    const res = querySpillFile(file, {
        query: opts.query || null,
        section: opts.section || null,
        startLine,
        endLine: range?.[2] ? Number(range[2]) : startLine ? startLine + 120 : null,
        maxBytes,
    });
    if (opts.json) ctx.outLine(JSON.stringify(res, null, 2));
    else if (res.ok) ctx.outLine(maxLines !== undefined ? capCliTextOutput(res.text, { maxLines }) : res.text);
    else ctx.errLine(`✗ ${res.error || "spill query failed"}`);
    if (!res.ok) ctx.exit(1);
    return true;
}

/** What this session has read before, so that reading a file again can show only what changed. */
async function loadReadHistory(ctx, dir) {
    const sessionId = ctx.getSessionId();
    if (!sessionId) return null;
    try {
        const { readEngineSession } = await loadSessionStoreHelpers(dir);
        const state = readEngineSession(sessionId, { sessionCache: ctx.io.sessionCache });
        if (!state.readSnapshots || typeof state.readSnapshots !== "object") state.readSnapshots = {};
        const promptTurn = Number(state.promptTurnCount);
        if (Number.isFinite(promptTurn) && promptTurn > 0) return { state, turn: { sessionTurn: promptTurn } };
        state.readTurn = (Number(state.readTurn) || 0) + 1;
        return { state, turn: { sessionTurn: state.readTurn, maxTurnGap: 32 } };
    } catch {
        return null;
    }
}

function normalizeLineRangeToken(raw) {
    const trimmed = String(raw ?? "").trim();
    const mRange = /^L?(\d+)\s*(?:-|\.\.|:)\s*L?(\d+)$/i.exec(trimmed);
    if (mRange) return `L${mRange[1]}-L${mRange[2]}`;
    const mSingle = /^L?(\d+)$/i.exec(trimmed);
    return mSingle ? `L${mSingle[1]}` : trimmed;
}

const BATCH_WIDE_RANGE_MIN_LINES = 160;
const BATCH_DENSE_RANGE_MIN_LINES = 120;
const BATCH_DENSE_RANGE_MIN_BYTES = 4800;
const BATCH_CROWDED_RANGE_MIN_LINES = 70;
const BATCH_HUGE_SYMBOL_MIN_LINES = 160;
const BATCH_HUGE_SYMBOL_MIN_BYTES = 5200;

function resolveBatchAutoFoldThresholds(ctx) {
    const meta = getBatchContext();
    const batchOpCount = ctx.io.batchOpCount ?? meta?.batchOpCount ?? 1;
    const batchSoftPerOpBytes = ctx.io.batchSoftPerOpBytes ?? meta?.batchSoftPerOpBytes ?? null;
    if (batchOpCount >= 3 && Number.isFinite(batchSoftPerOpBytes) && batchSoftPerOpBytes > 0) {
        return {
            batchOpCount,
            batchSoftPerOpBytes,
            denseMinLines: BATCH_CROWDED_RANGE_MIN_LINES,
            denseMinBytes: Math.min(BATCH_DENSE_RANGE_MIN_BYTES, Math.floor(batchSoftPerOpBytes * 1.25)),
            minSymbols: 2,
        };
    }
    return {
        batchOpCount,
        batchSoftPerOpBytes,
        denseMinLines: BATCH_DENSE_RANGE_MIN_LINES,
        denseMinBytes: BATCH_DENSE_RANGE_MIN_BYTES,
        minSymbols: 3,
    };
}

function readSafeLinesForSlice(dir, file) {
    const absRoot = resolve(dir);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const safe = resolveSafeRepoFile(absRoot, realRoot, file);
    if (!safe) return null;
    try {
        const raw = readSourceFileCached(safe.realFile, safe.stat);
        return raw === null ? null : raw.split(/\r?\n/);
    } catch {
        return null;
    }
}

function estimateSliceBytes(lines, start, end) {
    if (!lines?.length) return 0;
    const s = Math.max(1, start);
    const e = Math.min(lines.length, end);
    let bytes = 0;
    for (let ln = s; ln <= e; ln++) bytes += Buffer.byteLength(`${ln}: ${lines[ln - 1]}\n`, "utf8");
    return bytes;
}

function isRangeCoveredInHistory(history, dir, file, start, end, coverageMod) {
    const seenSpans = history?.state?.seenSpans;
    if (!seenSpans) return false;
    const matched = coverageMod.findCoverageEntry(seenSpans, file, { root: dir });
    if (!matched?.intervals.length) return false;
    const { seenMtimes, seenVersions } = history.state;
    if (
        (seenMtimes || seenVersions) &&
        !coverageMod.isCoverageRevisionFresh(seenMtimes, matched.key, resolve(dir, file), file, seenVersions)
    )
        return false;
    return isSpanCovered(seenSpans, matched.key, start, end, 1);
}

function classifyBatchAutoFoldCandidate(ctx, dir, tok, thresholds) {
    const p = parseSpanSpec(tok);
    if (!p?.file || p.symbol) return null;
    const file = mapCwdRelativeTarget(ctx, dir, p.file, false);
    if (!p.hasExplicitRange) {
        return { kind: "bare", file, start: 1, end: null };
    }
    if (!/:L?\d+-L?\d+$/i.test(tok)) return null;
    const spanLen = p.end - p.start + 1;
    if (spanLen >= BATCH_WIDE_RANGE_MIN_LINES) {
        return { kind: "wide_range", file, start: p.start, end: p.end, minRangeLines: BATCH_WIDE_RANGE_MIN_LINES };
    }
    const denseMinLines = thresholds?.denseMinLines ?? BATCH_DENSE_RANGE_MIN_LINES;
    const denseMinBytes = thresholds?.denseMinBytes ?? BATCH_DENSE_RANGE_MIN_BYTES;
    if (spanLen >= denseMinLines) {
        const lines = readSafeLinesForSlice(dir, file);
        if (estimateSliceBytes(lines, p.start, p.end) > denseMinBytes) {
            return {
                kind: "dense_range",
                file,
                start: p.start,
                end: p.end,
                minRangeLines: denseMinLines,
            };
        }
    }
    return null;
}

async function planBatchAutoFold(ctx, dir, globalDir, rawList, opts, history, { maxBytes }) {
    if (!rawList.length) return null;
    const thresholds = resolveBatchAutoFoldThresholds(ctx);
    const candidates = rawList.map((tok, idx) => ({
        idx,
        tok,
        cand: classifyBatchAutoFoldCandidate(ctx, dir, tok, thresholds),
    }));
    const eligible = candidates.filter((c) => c.cand !== null);
    if (!eligible.length) return null;

    const uniqueFiles = [...new Set(eligible.map((e) => e.cand.file))];
    const [, { buildFoldedFileView }, coverageMod] = await Promise.all([
        ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: uniqueFiles }),
        import("../../ask/fold.js"),
        import("../../ask/coverage.js"),
    ]);

    const candCount = Math.max(1, eligible.length);
    const sepOverhead = 2 * Math.max(0, rawList.length - 1);
    const perViewMaxBytes = maxBytes
        ? Math.max(
              48,
              Math.floor((maxBytes - 1 - sepOverhead) / Math.max(1, rawList.length)) - BATCH_AUTO_FOLD_FOOTER_BYTES,
          )
        : undefined;
    const softTargetCap =
        thresholds.batchOpCount >= 3 && thresholds.batchSoftPerOpBytes
            ? Math.max(1000, Math.floor(thresholds.batchSoftPerOpBytes * 1.15))
            : 4200;
    const compactTargetBytes = opts.maxBytes
        ? perViewMaxBytes
        : Math.min(perViewMaxBytes ?? softTargetCap, Math.max(1000, Math.floor(softTargetCap / candCount)));

    const foldedByIdx = new Map();
    for (const { idx, cand } of eligible) {
        if (history) {
            const checkEnd = cand.end !== null ? cand.end : (readSafeLinesForSlice(dir, cand.file)?.length ?? 0);
            if (
                checkEnd >= cand.start &&
                isRangeCoveredInHistory(history, dir, cand.file, cand.start, checkEnd, coverageMod)
            )
                continue;
        }
        const view =
            cand.kind === "bare"
                ? buildFoldedFileView(dir, cand.file, {
                      contextDir: globalDir,
                      outlineOnly: true,
                      minTotalLines: 161,
                      minSymbols: 3,
                      compactTargetBytes,
                      ...(perViewMaxBytes ? { maxBytes: perViewMaxBytes } : {}),
                  })
                : buildFoldedFileView(dir, cand.file, {
                      contextDir: globalDir,
                      range: [cand.start, cand.end],
                      minRangeLines: cand.minRangeLines,
                      minSymbols: thresholds.minSymbols,
                      compactTargetBytes,
                      ...(perViewMaxBytes ? { maxBytes: perViewMaxBytes } : {}),
                  });
        if (!view.skipped && !view.error && view.foldedCount > 0) {
            foldedByIdx.set(idx, view);
        }
    }
    if (!foldedByIdx.size) return null;
    return foldedByIdx;
}

async function maybeAutoFoldOverflowBlocks(ctx, dir, globalDir, blocks, opts, { maxBytes, formatReadSpans }) {
    const candidates = [];
    for (let i = 0; i < blocks.length; i++) {
        const blk = blocks[i];
        if (!blk || blk.error || blk.alreadySeen || blk.isDelta || !blk.file || !blk.startLine) continue;
        const origEnd = blk._meta?.targetEnd ?? blk.endLine;
        const spanLen = origEnd - blk.startLine + 1;
        const isHugeSymbol =
            Boolean(blk._meta?.symbol) &&
            (spanLen >= BATCH_HUGE_SYMBOL_MIN_LINES ||
                Buffer.byteLength(blk.code ?? "", "utf8") > BATCH_HUGE_SYMBOL_MIN_BYTES);
        if (blk.truncated || isHugeSymbol) {
            candidates.push({ idx: i, blk, origEnd, isHugeSymbol });
        }
    }
    if (!candidates.length) return new Map();

    const uniqueFiles = [...new Set(candidates.map((c) => c.blk.file))];
    const [, { buildFoldedFileView }] = await Promise.all([
        ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: uniqueFiles }),
        import("../../ask/fold.js"),
    ]);

    const perViewMaxBytes = maxBytes
        ? Math.max(48, Math.floor((maxBytes - 1) / Math.max(1, blocks.length)) - BATCH_AUTO_FOLD_FOOTER_BYTES)
        : undefined;
    const compactTargetBytes = opts.maxBytes
        ? perViewMaxBytes
        : Math.min(perViewMaxBytes ?? 4200, Math.max(1800, Math.floor(4200 / Math.max(1, candidates.length))));

    const replacements = new Map();
    for (const { idx, blk, origEnd, isHugeSymbol } of candidates) {
        const view = buildFoldedFileView(dir, blk.file, {
            contextDir: globalDir,
            range: [blk.startLine, origEnd],
            outlineOnly: isHugeSymbol,
            minSymbols: 2,
            compactTargetBytes,
            ...(perViewMaxBytes ? { maxBytes: perViewMaxBytes } : {}),
        });
        if (view.skipped || view.error || !(view.foldedCount > 0)) continue;
        const rawBlockBytes = Buffer.byteLength(formatReadSpans({ blocks: [blk] }), "utf8");
        if (blk.truncated || view.renderedBytes < rawBlockBytes * 0.9) {
            replacements.set(idx, view);
        }
    }
    return replacements;
}

function resolveSkeletonFiles(spansArg) {
    return (Array.isArray(spansArg) ? spansArg : [spansArg])
        .flatMap((s) => String(s).split(","))
        .map((s) => parseSpanSpec(s)?.file || s.trim())
        .filter(Boolean);
}

function parseReadNumericOptions(ctx, opts) {
    const rawLimit = parseNonNegIntOption(opts.limit, "--limit", ctx, 1);
    const maxLines = parseNonNegIntOption(opts.maxLines, "--max-lines", ctx, 1);
    const explicitMaxBytes = parseNonNegIntOption(opts.maxBytes, "--max-bytes", ctx, 128);
    const startOpt = parseNonNegIntOption(opts.start, "--start", ctx, 1);
    const endOpt = parseNonNegIntOption(opts.end, "--end", ctx, 1);
    const invalid =
        (opts.limit !== undefined && rawLimit === undefined) ||
        (opts.maxLines !== undefined && maxLines === undefined) ||
        (opts.maxBytes !== undefined && explicitMaxBytes === undefined) ||
        (opts.start !== undefined && startOpt === undefined) ||
        (opts.end !== undefined && endOpt === undefined);
    if (invalid) return null;
    const limit =
        rawLimit !== undefined && maxLines !== undefined ? Math.min(rawLimit, maxLines) : (rawLimit ?? maxLines);
    const maxBytes =
        explicitMaxBytes ?? (ctx.io.inBatch && !opts.full ? ctx.io.batchMaxBytes || BATCH_MAX_BYTES : undefined);
    return { limit, maxLines, maxBytes, explicitMaxBytes, startOpt, endOpt };
}

function buildEffectiveReadOpts(opts, startOpt, endOpt) {
    const rawLines = Array.isArray(opts.lines) ? opts.lines : opts.lines ? [opts.lines] : [];
    const effectiveLines = rawLines
        .flatMap((rng) => String(rng).split(","))
        .map(normalizeLineRangeToken)
        .filter(Boolean);
    if (startOpt !== undefined || endOpt !== undefined) {
        const s = startOpt ?? 1;
        const e = endOpt !== undefined ? Math.max(s, endOpt) : s + 119;
        effectiveLines.push(`L${s}-L${e}`);
    }
    const origLen = Array.isArray(opts.lines) ? opts.lines.length : opts.lines ? 1 : 0;
    const effectiveOpts = effectiveLines.length !== origLen ? { ...opts, lines: effectiveLines } : opts;
    return { effectiveLines, effectiveOpts };
}

function isBareSpanToken(tok) {
    const p = parseSpanSpec(tok);
    return !p?.hasExplicitRange && !p?.symbol;
}

function applyEffectiveLinesToRawList(rawList, effectiveLines) {
    if (effectiveLines.length === 0) return rawList;
    if (rawList.length === 1) {
        return isBareSpanToken(rawList[0])
            ? effectiveLines.map((rng) => `${rawList[0]}:${String(rng).trim()}`)
            : rawList;
    }
    if (rawList.length <= 1) return rawList;
    const bareCount = rawList.filter(isBareSpanToken).length;
    let bareIdx = 0;
    return rawList.flatMap((tok, idx) => {
        if (!isBareSpanToken(tok)) return [tok];
        if (effectiveLines.length === 1) return [`${tok}:${String(effectiveLines[0]).trim()}`];
        if (effectiveLines.length === rawList.length) return [`${tok}:${String(effectiveLines[idx]).trim()}`];
        if (effectiveLines.length === bareCount) return [`${tok}:${String(effectiveLines[bareIdx++]).trim()}`];
        return effectiveLines.map((rng) => `${tok}:${String(rng).trim()}`);
    });
}

function isBatchAutoFoldEligible(ctx, opts, isWs, limit) {
    return (
        !isWs &&
        Boolean(ctx.io.inBatch) &&
        !opts.full &&
        !opts.hashes &&
        !opts.json &&
        !opts.callers &&
        limit === undefined
    );
}

function buildReadSpansOpts({ ctx, opts, history, rawListLen, limit, maxBytes, preFolded }) {
    const { seenSpans, seenMtimes, seenVersions, readSnapshots } = history?.state ?? {};
    const allowSeenStub =
        !opts.full &&
        !opts.json &&
        Boolean(seenSpans) &&
        (Boolean(ctx.io.inBatch) || rawListLen >= 2 || Boolean(opts.dedup));
    const preFoldedBytes = preFolded
        ? [...preFolded.values()].reduce(
              (sum, v) => sum + Buffer.byteLength(`${v.text}\n${BATCH_AUTO_FOLD_FOOTER}`, "utf8") + 2,
              0,
          )
        : 0;
    const readMaxBytes =
        maxBytes !== undefined ? (preFoldedBytes > 0 ? Math.max(128, maxBytes - preFoldedBytes) : maxBytes) : undefined;
    const compactHashes = isCompactHashesRequested(opts);
    const readOpts = {
        full: Boolean(opts.full),
        callers: Boolean(opts.callers),
        ...(opts.hashes ? { hashes: true } : {}),
        ...(compactHashes ? { compactHashes: true } : {}),
        ...(allowSeenStub ? { seenSpans, seenMtimes, seenVersions, allowSeenStub } : {}),
        ...(history ? { readSnapshots, ...history.turn } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(readMaxBytes !== undefined ? { maxBytes: readMaxBytes } : {}),
        antigravityPipeCap: Boolean(ctx.io.antigravityPipeCap),
    };
    return { readOpts, readMaxBytes };
}

async function emitPlainReadResult({ ctx, dir, r, opts, explicitMaxBytes, history, formatReadSpans }) {
    const rawRendered = opts.json ? "" : formatReadSpans(r);
    const rendered =
        !opts.json && explicitMaxBytes !== undefined && Buffer.byteLength(rawRendered, "utf8") > explicitMaxBytes
            ? capCliTextOutput(rawRendered, { maxBytes: explicitMaxBytes })
            : rawRendered;
    if (rendered === rawRendered) await recordReadSeenSpans(ctx, dir, r, rendered, history);
    if (opts.json) ctx.outLine(JSON.stringify(r, null, 2));
    else ctx.writeOut(rendered);
    if (r.blocks.every((b) => b.error)) ctx.exit(1);
}

function buildSpecIndexQueues(rawList, preFolded) {
    const queues = new Map();
    for (let idx = 0; idx < rawList.length; idx++) {
        if (preFolded?.has(idx)) continue;
        const sp = rawList[idx];
        let q = queues.get(sp);
        if (!q) {
            q = [];
            queues.set(sp, q);
        }
        q.push(idx);
    }
    return queues;
}

function claimEarliestSpecSlot(rawSpec, specQueueByText) {
    if (!rawSpec) return Infinity;
    const exactQ = specQueueByText.get(rawSpec);
    if (exactQ?.length) return exactQ.shift();
    let earliestIdx = Infinity;
    for (const part of rawSpec.split(", ")) {
        const q = specQueueByText.get(part);
        if (q?.length) earliestIdx = Math.min(earliestIdx, q.shift());
    }
    return earliestIdx;
}

function mapBlocksToSpecSlots(rawList, preFolded, blocks) {
    const specQueueByText = buildSpecIndexQueues(rawList, preFolded);
    const blockSlots = new Map();
    const unmappedBlocks = [];
    for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
        const earliestIdx = claimEarliestSpecSlot(String(blocks[bIdx]?.spec ?? ""), specQueueByText);
        if (!Number.isFinite(earliestIdx)) {
            unmappedBlocks.push(bIdx);
            continue;
        }
        let list = blockSlots.get(earliestIdx);
        if (!list) {
            list = [];
            blockSlots.set(earliestIdx, list);
        }
        list.push(bIdx);
    }
    return { blockSlots, unmappedBlocks };
}

function collectMergedReadPieces({ rawList, blocks, preFolded, postFolded, formatReadSpans }) {
    const { blockSlots, unmappedBlocks } = mapBlocksToSpecSlots(rawList, preFolded, blocks);
    const foldedViews = [];
    const verbatimBlocks = [];
    const pieces = [];
    const pushReadBlock = (bIdx) => {
        if (postFolded.has(bIdx)) {
            const v = postFolded.get(bIdx);
            foldedViews.push(v);
            pieces.push(`${v.text}\n${BATCH_AUTO_FOLD_FOOTER}`);
            return;
        }
        const blk = blocks[bIdx];
        verbatimBlocks.push(blk);
        pieces.push(formatReadSpans({ blocks: [blk] }).trimEnd());
    };
    for (let idx = 0; idx < rawList.length; idx++) {
        if (preFolded?.has(idx)) {
            const v = preFolded.get(idx);
            foldedViews.push(v);
            pieces.push(`${v.text}\n${BATCH_AUTO_FOLD_FOOTER}`);
            continue;
        }
        for (const bIdx of blockSlots.get(idx) ?? []) pushReadBlock(bIdx);
    }
    for (const bIdx of unmappedBlocks) pushReadBlock(bIdx);
    return { foldedViews, verbatimBlocks, pieces };
}

async function emitMergedReadAndFoldedOutput({
    ctx,
    dir,
    rawList,
    r,
    preFolded,
    postFolded,
    maxBytes,
    history,
    formatReadSpans,
}) {
    const { foldedViews, verbatimBlocks, pieces } = collectMergedReadPieces({
        rawList,
        blocks: r.blocks,
        preFolded,
        postFolded,
        formatReadSpans,
    });
    if (verbatimBlocks.length === 0 && foldedViews.length > 0) {
        const { rendered, wasTruncated, combinedBytes } = renderAutoFoldedViews(foldedViews, maxBytes);
        ctx.outLine(rendered);
        await recordFoldedSeenSpans(ctx, dir, foldedViews, wasTruncated, combinedBytes);
        return;
    }
    const rawCombined = pieces.filter(Boolean).join("\n\n");
    const combinedBytes = Buffer.byteLength(rawCombined, "utf8");
    const rendered =
        maxBytes && combinedBytes + 1 > maxBytes
            ? truncateFenceSafeBytes(rawCombined, maxBytes - 1, { footer: "… [truncated]" })
            : rawCombined;
    const combinedTruncated = rendered !== rawCombined;
    const renderedWithNewline = `${rendered}\n`;
    if (verbatimBlocks.length > 0 && !combinedTruncated) {
        await recordReadSeenSpans(ctx, dir, { blocks: verbatimBlocks }, renderedWithNewline, history);
    }
    await recordFoldedSeenSpans(ctx, dir, foldedViews, combinedTruncated, combinedBytes);
    ctx.writeOut(renderedWithNewline);
    if (foldedViews.length === 0 && verbatimBlocks.every((b) => b.error)) ctx.exit(1);
}

export async function executeReadOrViewAction(ctx, spansArg, opts, isViewAlias = false) {
    if (await printSpill(ctx, spanTokens(spansArg)[0] || "", opts)) return;
    if (opts.skeleton) return printSkeletons(ctx, resolveSkeletonFiles(spansArg), opts);

    const parsedNums = parseReadNumericOptions(ctx, opts);
    if (!parsedNums) return;
    const { limit, maxLines, maxBytes, explicitMaxBytes, startOpt, endOpt } = parsedNums;
    const { effectiveLines, effectiveOpts } = buildEffectiveReadOpts(opts, startOpt, endOpt);
    if (shouldRouteToFoldedView(spansArg, effectiveOpts, isViewAlias))
        return executeFoldedView(ctx, spansArg, effectiveOpts, maxBytes, maxLines);

    const split = ctx.splitTrailingDir(spansArg);
    const dir = ctx.queryRoot(split.dirArg);
    const globalDir = ctx.getGlobalDir();
    const rawList = applyEffectiveLinesToRawList(split.rawList, effectiveLines)
        .flatMap((sp) => String(sp ?? "").split(","))
        .map((sp) => sp.trim())
        .filter(Boolean)
        .map((sp) => mapCwdRelativeTarget(ctx, dir, sp, true));
    const [{ canFastSliceExplicitSpans, readSpans, formatReadSpans }, { readWorkspaceMeta }] = await Promise.all([
        import("../../ask/read-spans.js"),
        import("../../context/workspace-path.js"),
    ]);
    const isWs = Boolean(readWorkspaceMeta(dir, globalDir));
    const canBatchAutoFold = isBatchAutoFoldEligible(ctx, opts, isWs, limit);
    const history = await loadReadHistory(ctx, dir);
    const preFolded = canBatchAutoFold
        ? await planBatchAutoFold(ctx, dir, globalDir, rawList, opts, history, { maxBytes })
        : null;

    if (preFolded && preFolded.size === rawList.length) {
        const views = rawList.map((_, idx) => preFolded.get(idx));
        const { rendered, wasTruncated, combinedBytes } = renderAutoFoldedViews(views, maxBytes);
        ctx.outLine(rendered);
        await recordFoldedSeenSpans(ctx, dir, views, wasTruncated, combinedBytes);
        return;
    }

    const remainingSpecs = preFolded ? rawList.filter((_, idx) => !preFolded.has(idx)) : rawList;
    if (isWs || opts.callers || !canFastSliceExplicitSpans(dir, remainingSpecs))
        await ctx.refreshBefore(dir, opts, { bounded: true, targetPaths: remainingSpecs });

    const { readOpts, readMaxBytes } = buildReadSpansOpts({
        ctx,
        opts,
        history,
        rawListLen: rawList.length,
        limit,
        maxBytes,
        preFolded,
    });
    const r = isWs
        ? (await import("../../workspace/workspace.js")).federateRead(dir, globalDir, remainingSpecs, readOpts)
        : readSpans(dir, remainingSpecs, { contextDir: globalDir, ...readOpts });
    const postFolded = canBatchAutoFold
        ? await maybeAutoFoldOverflowBlocks(ctx, dir, globalDir, r.blocks, opts, {
              maxBytes: readMaxBytes,
              formatReadSpans,
          })
        : new Map();

    if (!preFolded && postFolded.size === 0) {
        await emitPlainReadResult({ ctx, dir, r, opts, explicitMaxBytes, history, formatReadSpans });
        return;
    }
    await emitMergedReadAndFoldedOutput({
        ctx,
        dir,
        rawList,
        r,
        preFolded,
        postFolded,
        maxBytes,
        history,
        formatReadSpans,
    });
}
