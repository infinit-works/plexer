/** Hands a plan from the model that wrote it to the one that carries it out. */
import { existsSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { loadGraphCached } from "../../context/graph-store.js";
import { incomingEdges } from "../format.js";
import { linkTestsForGraph } from "../../context/test-links.js";
import { isFileLikeNode } from "../../util/fs.js";
import { GENERIC_MEMBER_NAMES } from "../../util/id.js";
import { contextDirFor, isTestPath } from "../../util/paths.js";
import {
    fileReader,
    fmtLine,
    invalidateSpanIfModified,
    isOutsideRelativePath,
    isSpanCovered,
    normalizeRelFile,
    parseNodeSpan,
} from "../../util/spans.js";
import { truncateFenceSafeBytes } from "../../util/truncate.js";
import { buildUniqueRepoLabels } from "./workspace-paths.js";

const TOOL_SYMBOL_NAMES = new Set(
    "edit_file read_file write_file run_command view_file replace_file_content multi_replace_file_content write_to_file grep_search find_by_name exit_plan_mode enter_plan_mode update_steps update_focus".split(
        " ",
    ),
);
const HANDOFF_STOP_SYMBOLS = new Set([
    ...TOOL_SYMBOL_NAMES,
    ..."__init__ __str__ __repr__ __new__ main test setup teardown init run get set new close open start stop error data value result config options args params kwargs self this".split(
        " ",
    ),
]);

function isFileOrSpanSeen(agyState, label, relPath, startLine = 1, endLine = 1) {
    const norm = normalizeRelFile(relPath),
        seen = agyState?.seenSpans;
    return (
        isSpanCovered(seen, norm, startLine, endLine, 1) ||
        isSpanCovered(seen, `${label}/${norm}`, startLine, endLine, 1)
    );
}

function hasAnySeenSpanInFile(agyState, label, relPath) {
    const norm = normalizeRelFile(relPath),
        seen = agyState?.seenSpans ?? {};
    return Boolean(seen[norm]?.length || seen[`${label}/${norm}`]?.length);
}

function isWholeFileSeen(agyState, label, relPath, totalLines = 0) {
    const norm = normalizeRelFile(relPath),
        seen = agyState?.seenSpans;
    return totalLines > 0
        ? isSpanCovered(seen, norm, 1, totalLines, 0.85) || isSpanCovered(seen, `${label}/${norm}`, 1, totalLines, 0.85)
        : hasAnySeenSpanInFile(agyState, label, relPath);
}

function extractPlanReferences(planText, workspaceDirs) {
    const fileCandidates = new Set(),
        symbolCandidates = new Set(),
        rangeCandidates = [],
        seenRanges = new Set();
    const addRange = (fileRel, rawStart, rawEnd) => {
        const start = Number.parseInt(rawStart, 10),
            end = rawEnd ? Number.parseInt(rawEnd, 10) : start;
        const normFile = normalizeRelFile(fileRel);
        if (!normFile || !Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < start) return;
        const rk = `${normFile}:${start}-${end}`;
        if (!seenRanges.has(rk)) {
            seenRanges.add(rk);
            rangeCandidates.push({ file: normFile, start, end });
        }
    };
    for (const m of planText.matchAll(/file:\/\/([^\s)#`"'<>]+)(?:#([^\s)`"'<>]+))?/g)) {
        let p = m[1];
        try {
            p = decodeURIComponent(p);
        } catch {
            /* keep raw */
        }
        let matchedRel = null;
        for (const ws of workspaceDirs) {
            const rel = relative(resolve(ws), resolve(p)).replace(/\\/g, "/");
            if (!isOutsideRelativePath(rel)) {
                fileCandidates.add(rel);
                matchedRel ||= rel;
            }
        }
        const normP = p.replace(/\\/g, "/");
        fileCandidates.add(normP);
        const rm = m[2] && /^L?(\d+)(?:-L?(\d+))?$/i.exec(m[2].trim());
        if (rm) addRange(matchedRel || normP, rm[1], rm[2]);
    }
    for (const m of planText.matchAll(/`([^`\n]{2,120})`/g)) {
        const raw = m[1].trim(),
            colon = raw.indexOf(":");
        if (colon > 0 && /[./]/.test(raw.slice(0, colon))) {
            const filePart = normalizeRelFile(raw.slice(0, colon));
            fileCandidates.add(filePart);
            const rm = /^L?(\d+)(?:-L?(\d+))?$/i.exec(raw.slice(colon + 1).trim());
            if (rm) addRange(filePart, rm[1], rm[2]);
        } else if (/\.[A-Za-z0-9]{1,8}$/.test(raw) && !raw.includes(" ")) {
            fileCandidates.add(normalizeRelFile(raw.replace(/^\.\//, "")));
        }
    }
    const symbolProse = planText.replace(
        /\b(?:matching|mirroring|like|similar to|unlike|versus|vs\.?|already exists(?:\s+in)?)\s+(?:`[^`\n]{2,120}`(?:\s*(?:,|and|or|\/)\s*`[^`\n]{2,120}`)*)/gi,
        " ",
    );
    for (const m of symbolProse.matchAll(/`([^`\n]{2,120})`/g)) {
        const raw = m[1].trim(),
            colon = raw.indexOf(":");
        let sym = null;
        if (colon > 0 && /[./]/.test(raw.slice(0, colon))) {
            const rest = raw.slice(colon + 1).trim();
            if (rest && !/^L?\d+(?:-L?\d+)?$/.test(rest) && !TOOL_SYMBOL_NAMES.has(rest.toLowerCase())) sym = rest;
        } else if (
            !(/\.[A-Za-z0-9]{1,8}$/.test(raw) && !raw.includes(" ")) &&
            /^[A-Za-z_][A-Za-z0-9_.]{2,80}$/.test(raw)
        ) {
            const dot = raw.indexOf(".");
            if (dot > 0) {
                const owner = raw.slice(0, dot).toLowerCase(),
                    member = raw.slice(dot + 1).toLowerCase();
                if (
                    !TOOL_SYMBOL_NAMES.has(member) &&
                    !HANDOFF_STOP_SYMBOLS.has(owner) &&
                    !GENERIC_MEMBER_NAMES.has(owner)
                )
                    sym = raw;
            } else if (!HANDOFF_STOP_SYMBOLS.has(raw.toLowerCase()) && !GENERIC_MEMBER_NAMES.has(raw.toLowerCase()))
                sym = raw;
        }
        if (sym) symbolCandidates.add(sym);
    }
    for (const m of planText.matchAll(
        /(?:^|[\s([{"'])((?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|luau|lua|java|rb|c|cpp|h|hpp))\b/g,
    )) {
        fileCandidates.add(normalizeRelFile(m[1]));
    }
    return { fileCandidates: [...fileCandidates], symbolCandidates: [...symbolCandidates], rangeCandidates };
}

function resolveGraphFile(graph, cand) {
    if (!graph?.nodes?.length || !cand) return null;
    const norm = normalizeRelFile(cand);
    if (graph._nodesByPath?.get(norm)?.some((n) => n.kind === "file")) return norm;
    let best = null,
        bestLen = Infinity;
    for (const n of graph.nodes) {
        if (n.kind !== "file" || !n.path) continue;
        if (n.path === norm) return n.path;
        if ((n.path.endsWith(`/${norm}`) || norm.endsWith(`/${n.path}`)) && n.path.length < bestLen) {
            best = n.path;
            bestLen = n.path.length;
        }
    }
    return best;
}

function matchPlanRepoTargets(graph, fileCandidates, symbolCandidates) {
    const matchedFiles = new Set(),
        matchedSymbols = [],
        seenKeys = new Set();
    for (const cand of fileCandidates) {
        const rel = resolveGraphFile(graph, cand);
        if (rel) matchedFiles.add(rel);
    }
    const addSym = (n) => {
        const k = n.id ?? `${n.path}:${n.span || n.name}`;
        if (seenKeys.has(k)) return false;
        seenKeys.add(k);
        matchedSymbols.push(n);
        return true;
    };
    if (matchedFiles.size) {
        for (const symName of symbolCandidates) {
            const shortName = symName.split(".").pop();
            for (const n of graph.nodes)
                if (
                    !isFileLikeNode(n) &&
                    n.name &&
                    matchedFiles.has(n.path) &&
                    (n.name === symName || n.name === shortName)
                )
                    addSym(n);
        }
        return { matchedFiles, matchedSymbols };
    }
    for (const symName of symbolCandidates) {
        const shortName = symName.split(".").pop();
        const cands = graph.nodes.filter(
            (n) => !isFileLikeNode(n) && n.name && (n.name === symName || n.name === shortName),
        );
        if (cands.length === 1 && addSym(cands[0]) && cands[0].path) matchedFiles.add(cands[0].path);
    }
    return { matchedFiles, matchedSymbols };
}

function fileLineCountForPath(graph, readLines, relPath) {
    const norm = normalizeRelFile(relPath);
    const fn = (graph?._nodesByPath?.get(norm) ?? graph?.nodes ?? []).find(
        (n) => isFileLikeNode(n) && normalizeRelFile(n.path) === norm,
    );
    const fromGraph = Number(fn?.lines ?? fn?.lineCount ?? 0);
    return fromGraph > 0 ? fromGraph : (readLines?.(relPath)?.length ?? 0);
}

function hasOverlappingEmitted(state, fileKey, start, end) {
    const list = state.emittedRangesByFile.get(fileKey);
    if (!list?.length) return false;
    let covered = 0;
    for (const [s, e] of list) if (e >= start && s <= end) covered += Math.min(end, e) - Math.max(start, s) + 1;
    return covered / Math.max(1, end - start + 1) >= 0.75;
}

const recordEmittedRange = (state, fileKey, start, end) =>
    (state.emittedRangesByFile.get(fileKey) ?? state.emittedRangesByFile.set(fileKey, []).get(fileKey)).push([
        start,
        end,
    ]);

function appendBlockForRangeOrSym(kind, item, label, multiRoot, agyState, readLines, state, inlineMaxLines) {
    const rel = kind === "range" ? item.rel : item.path;
    const sp = kind === "range" ? item : parseNodeSpan(item);
    const lines = readLines(rel) || [];
    if (kind === "range" && !lines.length) return false;
    const start = kind === "range" ? Math.max(1, Math.min(lines.length, item.start)) : (sp?.start ?? 1);
    const end = kind === "range" ? Math.max(start, Math.min(lines.length, item.end)) : (sp?.end ?? start);
    if (isFileOrSpanSeen(agyState, label, rel, start, end)) return false;
    const ptrPrefix = multiRoot ? `${label}/` : "",
        fileKey = `${ptrPrefix}${rel}`,
        blockKey = `${fileKey}:${start}-${end}`;
    if (state.seenBlockKeys.has(blockKey) || hasOverlappingEmitted(state, fileKey, start, end)) return false;
    const spanLen = end - start + 1;
    if (kind === "range" && spanLen > inlineMaxLines) return false;
    state.seenBlockKeys.add(blockKey);

    let win = null;
    if (kind === "range") {
        win = { winStart: start, winEnd: end };
    } else if (sp && !(spanLen > inlineMaxLines && spanLen <= 90)) {
        const boundEnd = Math.min(lines.length, end);
        if (boundEnd >= start) {
            if (spanLen <= inlineMaxLines) win = { winStart: start, winEnd: boundEnd };
            else {
                let anchor = -1,
                    bestScore = 0;
                for (let ln = start; ln <= boundEnd; ln++) {
                    const hits = state.matchTokens.reduce(
                        (c, tok) => c + ((lines[ln - 1] ?? "").includes(tok) ? 1 : 0),
                        0,
                    );
                    if (hits > bestScore) {
                        bestScore = hits;
                        anchor = ln;
                    }
                }
                const winStart = anchor > start ? Math.max(start, Math.min(boundEnd - 54, anchor - 12)) : start;
                win = { winStart, winEnd: Math.min(boundEnd, winStart + 54) };
            }
        }
    }

    if (win && win.winEnd >= win.winStart) {
        const snippet = [];
        for (let ln = win.winStart; ln <= win.winEnd; ln++) snippet.push(fmtLine(ln, lines[ln - 1]));
        if (snippet.length) {
            if (win.winEnd < end)
                snippet.push(`… (+${end - win.winEnd} more lines; open ${fileKey}:L${win.winEnd + 1}-L${end})`);
            const hdr =
                kind === "range"
                    ? `${fileKey}:L${win.winStart}-L${win.winEnd}`
                    : `${item.name} (${fileKey}:L${win.winStart}-L${win.winEnd})`;
            state.targetBlocks.push(` • ${hdr}\n\`\`\`\n${snippet.join("\n")}\n\`\`\``);
            recordEmittedRange(state, fileKey, win.winStart, win.winEnd);
            return true;
        }
    }
    if (kind === "range") return false;
    state.targetBlocks.push(
        ` • ${item.name} (${fileKey}:${item.span || `L${start}`})${item.signature ? ` — ${item.signature}` : ""}`,
    );
    recordEmittedRange(state, fileKey, start, end);
    return true;
}

/** The ranges of consecutive line numbers in source printed as `12: code`. */
function numberedRuns(lines) {
    const runs = [];
    for (const line of lines) {
        const number = Number(/^\s*L?(\d+):/.exec(line)?.[1]),
            last = runs.at(-1);
        if (!number) continue;
        if (last && number === last[1] + 1) last[1] = number;
        else runs.push([number, number]);
    }
    return runs;
}

function extractSurvivingHandoffSpans(fitText) {
    const spans = [];
    let curFile = "",
        inFence = false,
        codeBuf = [];
    const flush = () => {
        if (curFile && codeBuf.length) {
            for (const [start, end] of numberedRuns(codeBuf)) spans.push({ key: curFile, start, end });
        }
        codeBuf = [];
    };
    for (const ln of String(fitText ?? "").split("\n")) {
        if (!inFence) {
            const m = /^\s*•\s+(?:[^\s(]+\s+\(([^():]+):L\d+|([^():]+):L\d+)/.exec(ln);
            if (m) {
                curFile = normalizeRelFile(m[1] || m[2]);
                continue;
            }
        }
        if (/^```/.test(ln)) {
            if (inFence) {
                flush();
                inFence = false;
                curFile = "";
            } else if (curFile) {
                inFence = true;
                codeBuf = [];
            }
            continue;
        }
        if (inFence) codeBuf.push(ln);
    }
    if (inFence) flush();
    return spans;
}

export function resolvePlanTargetFiles(workspaceDirs, planText, opts = {}) {
    if (typeof planText !== "string" || !planText.trim()) return [];
    const dirs = (Array.isArray(workspaceDirs) ? workspaceDirs : [workspaceDirs]).filter(Boolean);
    if (!dirs.length) return [];
    const { fileCandidates, symbolCandidates, rangeCandidates } = extractPlanReferences(planText, dirs);
    if (!fileCandidates.length && !symbolCandidates.length) return [];
    const multiRoot = dirs.length >= 2,
        labels = buildUniqueRepoLabels(dirs),
        out = new Set();
    for (let i = 0; i < dirs.length; i++) {
        const ctxDir = contextDirFor(dirs[i]);
        if (!existsSync(ctxDir)) continue;
        const graph = typeof opts.getGraph === "function" ? opts.getGraph(dirs[i]) : loadGraphCached(ctxDir);
        if (!graph?.nodes?.length) continue;
        const prefix = multiRoot ? `${labels[i]}/` : "";
        const { matchedFiles, matchedSymbols } = matchPlanRepoTargets(graph, fileCandidates, symbolCandidates);
        for (const rel of matchedFiles) {
            out.add(`${prefix}${rel}`);
            opts.planRefs?.add(rel);
        }
        for (const node of matchedSymbols) opts.planRefs?.add(`${node.path}:${node.name}`);
        for (const { file, start, end } of rangeCandidates) {
            const rel = resolveGraphFile(graph, file);
            if (matchedFiles.has(rel)) opts.planRefs?.add(`${rel}:L${start}-L${end}`);
        }
    }
    return [...out];
}

const isDeclarationFile = (p) => /\.d\.[cm]?ts$/i.test(String(p ?? ""));

function resolvePlanRepoTargets(ctx) {
    const { dir, graph, fileCandidates, symbolCandidates, rangeCandidates, agyState, ptrPrefix, state } = ctx;
    const { matchedFiles, matchedSymbols } = matchPlanRepoTargets(graph, fileCandidates, symbolCandidates);
    const matchedRanges = [];
    for (const rc of rangeCandidates) {
        const rel = resolveGraphFile(graph, rc.file);
        if (rel) {
            matchedFiles.add(rel);
            matchedRanges.push({ rel, start: rc.start, end: rc.end });
        }
    }
    for (const rel of matchedFiles) {
        state.matchedFiles.add(`${ptrPrefix}${rel}`);
        const absTarget = resolve(dir, rel);
        if (ptrPrefix) invalidateSpanIfModified(agyState, `${ptrPrefix}${rel}`, absTarget);
        invalidateSpanIfModified(agyState, rel, absTarget);
    }
    const rawFiles = [...matchedFiles].sort(),
        implFiles = rawFiles.filter((f) => !isDeclarationFile(f));
    const sortedFiles = implFiles.length ? implFiles : rawFiles;
    const rawSyms = [...matchedSymbols].sort(
        (a, b) =>
            (a.path ?? "").localeCompare(b.path ?? "") ||
            (parseNodeSpan(a)?.start ?? 0) - (parseNodeSpan(b)?.start ?? 0) ||
            String(a.name ?? "").localeCompare(String(b.name ?? "")),
    );
    const implSyms = rawSyms.filter((s) => !isDeclarationFile(s.path));
    return { sortedFiles, sortedSyms: implSyms.length ? implSyms : rawSyms, matchedRanges };
}

function appendUnseenFileSummaryBlocks(ctx) {
    const {
        sortedFiles,
        handledFiles,
        graph,
        readLines,
        agyState,
        label,
        ptrPrefix,
        inlineMaxLines,
        maxTargetBlocks,
        state,
    } = ctx;
    for (const rel of sortedFiles) {
        if (state.targetBlocks.length >= maxTargetBlocks || handledFiles.has(rel)) continue;
        const totalLines = fileLineCountForPath(graph, readLines, rel);
        if (
            (totalLines > inlineMaxLines && hasAnySeenSpanInFile(agyState, label, rel)) ||
            isWholeFileSeen(agyState, label, rel, totalLines)
        )
            continue;
        const lines = readLines(rel) || [];
        if (lines.length && lines.length <= inlineMaxLines) {
            state.targetBlocks.push(
                ` • ${ptrPrefix}${rel}:L1-L${lines.length}\n\`\`\`\n${lines.map((t, idx) => fmtLine(idx + 1, t)).join("\n")}\n\`\`\``,
            );
        } else {
            const syms = graph.nodes
                .filter((n) => n.path === rel && !isFileLikeNode(n) && n.name)
                .slice(0, 4)
                .map((n) => `${n.name} (${n.span || "L1"})`);
            state.targetBlocks.push(
                ` • ${ptrPrefix}${rel} (${lines.length || "?"}L)${syms.length ? `: ${syms.join(", ")}` : ""}`,
            );
        }
    }
}

const IMPORT_LINE_RE =
    /^\s*(?:import\b|from\s+\S+\s+import\b|use\s+|require\s*\(|export\s+(?:type\s+)?\{[^}]*\}\s+from\b)/;

function formatCallerSiteExcerpt(readLines, relPath, line, maxLen = 88) {
    if (!line || line < 1) return "";
    const text = String(readLines(relPath)?.[line - 1] ?? "")
        .trim()
        .replace(/\s+/g, " ");
    if (!text || IMPORT_LINE_RE.test(text)) return "";
    return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function collectUnseenRepoCallers(ctx, rel) {
    const { dir, graph, byId, readLines, agyState, label, ptrPrefix, state } = ctx;
    const edges = incomingEdges(graph, resolve(dir, rel), dir).sort((a, b) => {
        const sa = byId.get(a.source);
        const sb = byId.get(b.source);
        return Number(isTestPath(sa?.path ?? "")) - Number(isTestPath(sb?.path ?? ""));
    });
    for (const e of edges) {
        if (state.callerItems.length >= 4) break;
        const src = byId.get(e.source);
        if (!src?.path || !src?.name || src.path === rel) continue;
        const key = `${src.name}@${src.path}`;
        if (
            state.seenCallers.has(key) ||
            isWholeFileSeen(agyState, label, src.path, fileLineCountForPath(graph, readLines, src.path))
        )
            continue;
        state.seenCallers.add(key);
        const sites = (e.sites ?? []).filter((ln) => typeof ln === "number" && Number.isFinite(ln) && ln >= 1);
        const primarySite = sites[0] ?? (typeof e.line === "number" && e.line >= 1 ? e.line : null);
        const siteCode =
            !isTestPath(src.path) && state.callerSiteLines.length < 3
                ? formatCallerSiteExcerpt(readLines, src.path, primarySite)
                : "";
        if (siteCode) {
            const symTag = src.name && !siteCode.includes(src.name) ? ` [${src.name}]` : "";
            state.callerSiteLines.push(`caller: ${ptrPrefix}${src.path}:${primarySite} | ${siteCode}${symTag}`);
        }
        state.callerItems.push(
            `${src.name} (${sites.length ? `${ptrPrefix}${src.path}:L${sites.slice(0, 2).join(",L")}` : `${ptrPrefix}${basename(src.path)}`})`,
        );
    }
}

function collectUnseenRepoTests(ctx, rel) {
    const { graph, readLines, testLinks, agyState, label, ptrPrefix, sortedSyms, state } = ctx;
    const pushTest = (tf) => {
        if (
            !tf ||
            state.testItems.length >= 3 ||
            state.seenTests.has(tf) ||
            isWholeFileSeen(agyState, label, tf, fileLineCountForPath(graph, readLines, tf))
        )
            return;
        state.seenTests.add(tf);
        state.testItems.push(`${ptrPrefix}${tf}`);
    };
    if (typeof testLinks.testsForSymbol === "function") {
        for (const sym of sortedSyms.filter((s) => s.path === rel)) {
            for (const t of testLinks.testsForSymbol(sym.id, sym.path, true)) pushTest(t.testFile);
        }
    }
    for (const t of testLinks.testsForFile(rel)) pushTest(t.testFile);
}

function processPlanWorkspaceRepo(ctx) {
    const {
        dir,
        label,
        multiRoot,
        fileCandidates,
        symbolCandidates,
        rangeCandidates,
        agyState,
        opts,
        maxTargetBlocks,
        inlineMaxLines,
        state,
    } = ctx;
    const ctxDir = contextDirFor(dir);
    if (!existsSync(ctxDir)) return;
    const graph = typeof opts.getGraph === "function" ? opts.getGraph(dir) : loadGraphCached(ctxDir);
    if (!graph?.nodes?.length) return;
    const readLines = fileReader(dir),
        testLinks = linkTestsForGraph(graph);
    const byId = graph._byId ?? new Map(graph.nodes.map((n) => [n.id, n]));
    const ptrPrefix = multiRoot ? `${label}/` : "";
    const { sortedFiles, sortedSyms, matchedRanges } = resolvePlanRepoTargets({
        dir,
        graph,
        fileCandidates,
        symbolCandidates,
        rangeCandidates,
        agyState,
        ptrPrefix,
        state,
    });

    const handledFiles = new Set();
    for (const mr of matchedRanges) {
        if (state.targetBlocks.length >= maxTargetBlocks) break;
        if (
            appendBlockForRangeOrSym("range", mr, label, multiRoot, agyState, readLines, state, inlineMaxLines) ||
            hasAnySeenSpanInFile(agyState, label, mr.rel)
        )
            handledFiles.add(mr.rel);
    }
    for (const sym of sortedSyms) {
        if (state.targetBlocks.length >= maxTargetBlocks) break;
        if (
            appendBlockForRangeOrSym("sym", sym, label, multiRoot, agyState, readLines, state, inlineMaxLines) ||
            hasAnySeenSpanInFile(agyState, label, sym.path)
        )
            handledFiles.add(sym.path);
    }
    appendUnseenFileSummaryBlocks({
        sortedFiles,
        handledFiles,
        graph,
        readLines,
        agyState,
        label,
        ptrPrefix,
        opts,
        inlineMaxLines,
        maxTargetBlocks,
        state,
    });
    const linkCtx = { dir, graph, byId, readLines, testLinks, agyState, label, ptrPrefix, sortedSyms, state };
    for (const rel of sortedFiles) {
        collectUnseenRepoCallers(linkCtx, rel);
        collectUnseenRepoTests(linkCtx, rel);
    }
}

function formatPlanHandoffResult(state, opts, isExpanded, tier = "default") {
    const targetFiles = [...state.matchedFiles];
    if (
        !state.targetBlocks.length &&
        (opts.includeExecuteDirective || (!state.callerItems.length && !state.testItems.length))
    ) {
        if (!opts.includeExecuteDirective || !targetFiles.length) return null;
        return {
            text: `[plexer] execution handoff: planned targets (${targetFiles.slice(0, 4).join(", ")}) are already in context — batch planned edits directly in 1 parallel turn without re-reading or returning to plan review; run 1 narrow check and finish.`,
            spans: [],
            targetFiles,
        };
    }

    const header = opts.includeExecuteDirective
        ? "[plexer] execution handoff (unseen plan spans below; already-read files are in context — batch planned edits in 1 parallel turn without re-reading or returning to plan review):"
        : "[plexer] execution handoff (unseen plan targets & callers):";
    const callerSection = state.callerSiteLines.length
        ? `unseen callers:\n${state.callerSiteLines.map((line) => `  ${line}`).join("\n")}`
        : state.callerItems.length
          ? `unseen callers: ${state.callerItems.join(", ")}`
          : "";
    const sections = [
        header,
        state.targetBlocks.join("\n"),
        callerSection,
        state.testItems.length && `unseen tests: ${state.testItems.join(", ")}`,
    ].filter(Boolean);
    const maxBytes = opts.maxBytes ?? (isExpanded ? 2200 : tier === "compact" ? 1600 : 1800);
    const text = truncateFenceSafeBytes(sections.join("\n"), maxBytes, {
        footer: "",
        minKeepLines: 0,
        reserveBytes: 12,
    });
    return { text, spans: extractSurvivingHandoffSpans(text), targetFiles };
}

export function buildPlanExecutionHandoff(workspaceDirs, planText, agyState, opts = {}) {
    if (typeof planText !== "string" || !planText.trim()) return null;
    const dirs = (Array.isArray(workspaceDirs) ? workspaceDirs : [workspaceDirs]).filter(Boolean);
    if (!dirs.length) return null;
    const { fileCandidates, symbolCandidates, rangeCandidates } = extractPlanReferences(planText, dirs);
    if (!fileCandidates.length && !symbolCandidates.length && !rangeCandidates.length) return null;

    const matchTokens = [
        ...new Set([
            ...symbolCandidates,
            ...[...planText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{3,40})\b/g)].map((m) => m[1]),
        ]),
    ].slice(0, 24);
    const state = {
        targetBlocks: [],
        callerItems: [],
        callerSiteLines: [],
        testItems: [],
        seenCallers: new Set(),
        seenTests: new Set(),
        seenBlockKeys: new Set(),
        emittedRangesByFile: new Map(),
        matchedFiles: new Set(),
        matchTokens,
    };
    const multiRoot = dirs.length >= 2,
        labels = buildUniqueRepoLabels(dirs);
    const tier = opts.budgetTier ?? "default";
    const isExpanded = tier === "high";
    const maxTargetBlocks = opts.maxTargetBlocks ?? 4;
    const inlineMaxLines = opts.inlineMaxLines ?? (isExpanded ? 65 : tier === "compact" ? 45 : 50);

    for (let i = 0; i < dirs.length; i++) {
        processPlanWorkspaceRepo({
            dir: dirs[i],
            label: labels[i],
            multiRoot,
            fileCandidates,
            symbolCandidates,
            rangeCandidates,
            agyState,
            opts,
            maxTargetBlocks,
            inlineMaxLines,
            state,
        });
    }
    return formatPlanHandoffResult(state, opts, isExpanded, tier);
}
