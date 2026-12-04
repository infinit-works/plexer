/**
 * `plexer grep` core: regex search over the graph's indexed files, with hits
 * grouped by their innermost enclosing symbol and ranked by incoming-edge
 * count (coupling) — a grep that answers "which of these hits matters",
 * because plain `grep -rn` gives no way to tell a hit inside a
 * heavily-depended-on function from one inside dead code.
 *
 * Pure I/O + regex, no CLI/MCP concerns: `grep-cli.js` formats this into
 * human text and wires the CLI command; `mcp/tools.js` renders the same
 * shape for the `plexer_find_all` tool.
 */
import { resolve } from "node:path";
import { assertPrefixIndexed } from "../context/scopes.js";
import { computeInDegree } from "../context/symbol-query.js";
import { tryRealpath, tryStatSync } from "../util/fs.js";
import { isTestPath, normalizePathPrefix, pathUnderPrefix, pushMap } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import { MAX_SOURCE_READ_BYTES, escapeRegExp, resolveSafeRepoFile, spanRange } from "../util/span.js";
import { compileSafeUserRegex, findIgnoredMatchDirs } from "./user-regexp.js";
const DEFAULT_MAX_HITS = 120;
const DEFAULT_MAX_HITS_PER_SYMBOL = 8;
const MAX_HIT_TEXT = 160;
/** Innermost symbol containing `line`: among spans that contain it, the one
 * with the greatest start line. Symbols are pre-sorted ascending by start,
 * so the last containing match seen wins, and the scan can stop as soon as
 * a span starts after `line` — nothing later in the sort can contain it. */
function enclosingSymbol(symbols, line) {
    let found = null;
    let bestSpan = Infinity;
    for (const s of symbols) {
        if (s.start > line)
            break;
        if (line <= s.end) {
            const span = s.end - s.start;
            if (span <= bestSpan) {
                bestSpan = span;
                found = s.node;
            }
        }
    }
    return found;
}
function toSymbolRef(n) {
    const hash = n.id.indexOf("#");
    return { id: n.id, name: hash >= 0 ? n.id.slice(hash + 1) : n.name, kind: n.kind, path: n.path, span: n.span };
}
function getOrBuildGrepSymbolIndex(graph, inPrefix) {
    if (inPrefix === undefined && graph._grepSymbolIndex && graph._grepNodeLen === graph.nodes.length) {
        return graph._grepSymbolIndex;
    }
    const fileNodes = [];
    const symbolsByPath = new Map();
    for (const n of graph.nodes) {
        if (inPrefix !== undefined && !pathUnderPrefix(n.path, inPrefix))
            continue;
        if (n.kind === "file") {
            fileNodes.push(n);
            continue;
        }
        const b = spanRange(n.span);
        if (!b)
            continue;
        pushMap(symbolsByPath, n.path, { node: n, start: b.start, end: b.end });
    }
    for (const syms of symbolsByPath.values()) {
        syms.sort((a, b) => (a.start - b.start) || ((a.end - a.start) - (b.end - b.start)));
    }
    if (inPrefix === undefined) {
        Object.defineProperty(graph, "_grepSymbolIndex", { value: { fileNodes, symbolsByPath }, enumerable: false, configurable: true, writable: true });
        Object.defineProperty(graph, "_grepNodeLen", { value: graph.nodes.length, enumerable: false, configurable: true, writable: true });
    }
    return { fileNodes, symbolsByPath };
}
function getOrInitGrepTextCache(graph, repoRoot) {
    if (graph._grepFileTextCache && graph._grepFileTextRoot === repoRoot && graph._grepFileTextLen === graph.nodes.length) {
        return graph._grepFileTextCache;
    }
    const textCache = new Map();
    Object.defineProperty(graph, "_grepFileTextCache", { value: textCache, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(graph, "_grepFileTextRoot", { value: repoRoot, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(graph, "_grepFileTextLen", { value: graph.nodes.length, enumerable: false, configurable: true, writable: true });
    return textCache;
}
function getOrInitGrepSafePathCache(graph, absRoot, realRoot) {
    if (graph._grepSafePathCache && graph._grepSafePathRoot === absRoot && graph._grepSafePathRealRoot === realRoot && graph._grepSafePathLen === graph.nodes.length) {
        return graph._grepSafePathCache;
    }
    const pathCache = new Map();
    Object.defineProperty(graph, "_grepSafePathCache", { value: pathCache, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(graph, "_grepSafePathRoot", { value: absRoot, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(graph, "_grepSafePathRealRoot", { value: realRoot, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(graph, "_grepSafePathLen", { value: graph.nodes.length, enumerable: false, configurable: true, writable: true });
    return pathCache;
}
function readCachedGrepFileText(filePath, safe, textCache) {
    const st = safe.stat;
    const cached = textCache.get(filePath);
    if (cached !== undefined && st && st.mtimeMs === cached.mtimeMs && st.size === cached.size) {
        return cached.text;
    }
    let text;
    try {
        text = st ? readSourceFile(safe.realFile) : null;
    } catch {
        text = null;
    }
    textCache.set(filePath, {
        mtimeMs: st ? st.mtimeMs : -1,
        size: st ? st.size : -1,
        text,
    });
    return text;
}

function recordMatchedFileLines(file, lines, ctx) {
    const filePath = file.path;
    let symbols;
    let totalMatchedLines = 0;
    let fileHasHit = false;
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        if (ctx.isSimpleFixed ? !raw.includes(ctx.pattern) : !ctx.regex.test(raw)) continue;
        fileHasHit = true;
        totalMatchedLines++;
        const lineNo = i + 1;
        if (!symbols) symbols = ctx.symbolsByPath.get(filePath) ?? [];
        const sym = enclosingSymbol(symbols, lineNo);
        const key = sym ? sym.id : `file:${filePath}`;
        let group = ctx.groups.get(key);
        if (!group) {
            group = {
                symbol: sym ? toSymbolRef(sym) : null,
                path: filePath,
                inDegree: sym ? (ctx.inDegree.get(sym.id) ?? 0) : (ctx.inDegree.get(file.id) ?? ctx.inDegree.get(filePath) ?? 0),
                hits: [],
                omittedHits: 0,
            };
            ctx.groups.set(key, group);
        }
        if (group.hits.length >= ctx.maxHitsPerSymbol) {
            group.omittedHits = (group.omittedHits ?? 0) + 1;
            continue;
        }
        const trimmed = raw.trim();
        group.hits.push({ line: lineNo, text: trimmed.length > MAX_HIT_TEXT ? trimmed.slice(0, MAX_HIT_TEXT) : trimmed });
    }
    return { totalMatchedLines, fileHasHit };
}

function resolveGrepSafePath(filePath, absRoot, realRoot, safePathCache, textCache) {
    const cachedPath = safePathCache?.get(filePath);
    if (cachedPath) {
        const st = tryStatSync(cachedPath.realFile);
        if (st?.isFile() && st.size <= MAX_SOURCE_READ_BYTES) {
            return { ...cachedPath, stat: st };
        }
        safePathCache.delete(filePath);
        if (!st)
            textCache.delete(filePath);
    }
    const safe = resolveSafeRepoFile(absRoot, realRoot, filePath);
    if (safe && safePathCache) {
        safePathCache.set(filePath, { absFile: safe.absFile, realFile: safe.realFile, rel: safe.rel, realRel: safe.realRel });
    }
    return safe;
}

function createGrepPatternStates(specs, symbolsByPath, inDegree, maxHitsPerSymbol, needLinesByPath) {
    return specs.map((s) => ({
        isSimpleFixed: s.isSimpleFixed,
        pattern: s.pattern,
        regex: s.regex,
        symbolsByPath,
        inDegree,
        maxHitsPerSymbol,
        groups: new Map(),
        totalMatchedLines: 0,
        linesByPath: needLinesByPath ? new Map() : null,
    }));
}

function splitGrepFileLines(text) {
    const lines = text.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === "")
        lines.pop();
    return lines;
}

function matchFileAcrossPatternStates(file, text, states) {
    let lines = null;
    for (const st of states) {
        if (st.isSimpleFixed ? !text.includes(st.pattern) : !st.regex.test(text))
            continue;
        if (lines === null)
            lines = splitGrepFileLines(text);
        const matched = recordMatchedFileLines(file, lines, st);
        st.totalMatchedLines += matched.totalMatchedLines;
        if (matched.fileHasHit && st.linesByPath)
            st.linesByPath.set(file.path, lines);
    }
}

function collectGrepFileMatchesBatch(fileNodes, absRoot, realRoot, batchCtx) {
    const states = createGrepPatternStates(
        batchCtx.specs,
        batchCtx.symbolsByPath,
        batchCtx.inDegree,
        batchCtx.maxHitsPerSymbol,
        batchCtx.needLinesByPath,
    );
    let truncatedFiles = 0;
    for (const file of fileNodes) {
        const safe = resolveGrepSafePath(file.path, absRoot, realRoot, batchCtx.safePathCache, batchCtx.textCache);
        if (!safe)
            continue;
        const text = readCachedGrepFileText(file.path, safe, batchCtx.textCache);
        if (text === null) {
            truncatedFiles++;
            continue;
        }
        matchFileAcrossPatternStates(file, text, states);
    }
    return { states, truncatedFiles };
}
function rankGrepSymbolNameMatch(group, candTerms) {
    if (!group.symbol?.name || candTerms.length === 0)
        return 2;
    const nameLower = group.symbol.name.toLowerCase();
    const sep = Math.max(nameLower.lastIndexOf("."), nameLower.lastIndexOf(":"), nameLower.lastIndexOf("#"));
    const bare = sep >= 0 ? nameLower.slice(sep + 1) : nameLower;
    let best = 2;
    for (const normPat of candTerms) {
        if (nameLower === normPat || bare === normPat)
            return 0;
        if (bare.includes(normPat))
            best = 1;
    }
    return best;
}
function buildGrepContextBlocks(group, fileLines, contextLines, candTerms) {
    const symSpan = group.symbol ? spanRange(group.symbol.span) : null;
    const minLine = symSpan ? Math.max(1, symSpan.start) : 1;
    const maxLine = symSpan ? Math.min(fileLines.length, symSpan.end) : fileLines.length;
    const symSpanLen = symSpan ? maxLine - minLine + 1 : Infinity;
    const fullShortSym = symSpanLen <= (rankGrepSymbolNameMatch(group, candTerms) === 0 ? 22 : Math.max(12, contextLines * 3));
    const matchSet = new Set(group.hits.map((h) => h.line));
    const windows = [];
    for (const h of group.hits) {
        const hitRaw = (fileLines[h.line - 1] ?? "").trim();
        const extraAfter = hitRaw.endsWith("{") ? Math.max(contextLines, 6) : contextLines;
        const wStart = fullShortSym ? minLine : Math.max(minLine, h.line - contextLines);
        const wEnd = fullShortSym ? maxLine : Math.min(maxLine, h.line + extraAfter);
        const last = windows[windows.length - 1];
        if (last && wStart <= last.end + 1)
            last.end = Math.max(last.end, wEnd);
        else
            windows.push({ start: wStart, end: wEnd });
    }
    return windows.map((w) => {
        const blockLines = [];
        for (let ln = w.start; ln <= w.end; ln++) {
            const raw = fileLines[ln - 1] ?? "";
            blockLines.push({
                line: ln,
                text: raw.length > MAX_HIT_TEXT ? raw.slice(0, MAX_HIT_TEXT) : raw,
                isMatch: matchSet.has(ln),
            });
        }
        return { start: w.start, end: w.end, lines: blockLines };
    });
}
function normalizeInFilter(rawIn) {
    if (!rawIn)
        return undefined;
    const rawList = Array.isArray(rawIn) ? rawIn : String(rawIn).split(",");
    const list = [];
    for (const item of rawList) {
        for (const part of String(item ?? "").split(",")) {
            const norm = normalizePathPrefix(part);
            if (norm)
                list.push(norm);
        }
    }
    if (list.length === 0)
        return undefined;
    const unique = [...new Set(list)];
    return unique.length === 1 ? unique[0] : unique;
}

function compileGrepPatternSpec(entry, opts) {
    const isObj = entry && typeof entry === "object";
    const pattern = isObj ? String(entry.pattern ?? "") : String(entry ?? "");
    const fixed = isObj && entry.fixed !== undefined ? Boolean(entry.fixed) : Boolean(opts.fixed);
    const ignoreCase = isObj && entry.ignoreCase !== undefined ? Boolean(entry.ignoreCase) : Boolean(opts.ignoreCase);
    const source = fixed ? escapeRegExp(pattern) : pattern;
    const regex = compileSafeUserRegex(source, ignoreCase ? "im" : "m");
    const isSimpleFixed = Boolean(fixed && !ignoreCase);
    const regexFallbackNote = isObj ? entry.regexFallbackNote : undefined;
    return { pattern, fixed, ignoreCase, regex, isSimpleFixed, regexFallbackNote };
}

function finalizeSingleGrepResult(spec, st, fileNodes, repoRoot, truncatedFiles, maxHits, explicitContext, baseContextLines, sourceOpt, skipIgnoredScan = false) {
    const candTerms = (spec.fixed ? [spec.pattern] : spec.pattern.split(/\\?\||\|/))
        .map((t) => t.replace(/^(?:\\b|\\\.|[.:#^$\s])+|(?:\\b|\\\.|[.:#$()\s])+$/g, "").toLowerCase())
        .filter((t) => t.length >= 2);
    const allSortedGroups = [...st.groups.values()].sort(
        (a, b) =>
            Number(isTestPath(a.path)) - Number(isTestPath(b.path)) ||
            rankGrepSymbolNameMatch(a, candTerms) - rankGrepSymbolNameMatch(b, candTerms) ||
            b.inDegree - a.inDegree ||
            a.path.localeCompare(b.path),
    );
    const nonTestGroupCount = allSortedGroups.filter((g) => !isTestPath(g.path)).length || allSortedGroups.length;
    const contextLines = explicitContext
        ? baseContextLines
        : !sourceOpt && baseContextLines === 0
            ? 0
            : nonTestGroupCount <= 4
                ? 2
                : nonTestGroupCount <= 8
                    ? 1
                    : 0;
    const keptGroups = [];
    let collected = 0;
    let truncatedHits = 0;
    for (const g of allSortedGroups) {
        if (collected >= maxHits) {
            truncatedHits += g.hits.length + (g.omittedHits ?? 0);
            continue;
        }
        const remaining = maxHits - collected;
        if (g.hits.length > remaining) {
            const droppedInGroup = g.hits.length - remaining;
            g.hits = g.hits.slice(0, remaining);
            g.omittedHits = (g.omittedHits ?? 0) + droppedInGroup;
            truncatedHits += droppedInGroup;
        }
        collected += g.hits.length;
        if (st.linesByPath && g.hits.length > 0) {
            const fileLines = st.linesByPath.get(g.path);
            if (fileLines)
                g.contextBlocks = buildGrepContextBlocks(g, fileLines, contextLines, candTerms);
        }
        keptGroups.push(g);
    }
    const ignoredDirs =
        st.totalMatchedLines === 0 && repoRoot && !skipIgnoredScan
            ? findIgnoredMatchDirs(repoRoot, (text) => (spec.isSimpleFixed ? text.includes(spec.pattern) : spec.regex.test(text)))
            : [];
    return {
        pattern: spec.pattern,
        filesSearched: fileNodes.length,
        totalHits: st.totalMatchedLines,
        groups: keptGroups,
        truncated: { files: truncatedFiles, hits: truncatedHits },
        ...(ignoredDirs.length > 0 ? { ignoredDirs } : {}),
        ...(spec.regexFallbackNote ? { regexFallbackNote: spec.regexFallbackNote } : {}),
    };
}

export function grepGraphMany(graph, repoRoot, patterns, opts = {}) {
    const compiledSpecs = (Array.isArray(patterns) ? patterns : [patterns]).map((p) => compileGrepPatternSpec(p, opts));
    const maxHits = opts.maxHits ?? DEFAULT_MAX_HITS;
    const maxHitsPerSymbol = opts.maxHitsPerSymbol ?? DEFAULT_MAX_HITS_PER_SYMBOL;
    const explicitContext = opts.context !== undefined && opts.context !== null;
    const baseContextLines = Math.max(0, Number(opts.context ?? (opts.source ? 2 : 0)) || 0);
    const inDegree = computeInDegree(graph);
    const inPrefix = normalizeInFilter(opts.in);
    if (inPrefix)
        assertPrefixIndexed(graph, inPrefix);
    const { fileNodes, symbolsByPath } = getOrBuildGrepSymbolIndex(graph, inPrefix);
    const textCache = getOrInitGrepTextCache(graph, repoRoot);
    const absRoot = resolve(repoRoot);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const safePathCache = getOrInitGrepSafePathCache(graph, absRoot, realRoot);
    const needLinesByPath = baseContextLines > 0 || opts.source;
    const { states, truncatedFiles } = collectGrepFileMatchesBatch(fileNodes, absRoot, realRoot, {
        textCache,
        safePathCache,
        specs: compiledSpecs,
        symbolsByPath,
        inDegree,
        maxHitsPerSymbol,
        needLinesByPath,
    });
    const anyPatternMatched = states.some((s) => s.totalMatchedLines > 0);
    const skipIgnoredScan = Boolean(
        opts.skipIgnoredScan
        || (compiledSpecs.length >= 2 && !opts.includeIgnoredDirsOnMultiHit && anyPatternMatched),
    );
    const scopeLabel = inPrefix ? (Array.isArray(inPrefix) ? inPrefix.join(",") : inPrefix) : undefined;
    return compiledSpecs.map((spec, idx) => {
        const res = finalizeSingleGrepResult(spec, states[idx], fileNodes, repoRoot, truncatedFiles, maxHits, explicitContext, baseContextLines, opts.source, skipIgnoredScan);
        return scopeLabel ? { ...res, scope: scopeLabel } : res;
    });
}

export function grepGraph(graph, repoRoot, pattern, opts = {}) {
    return grepGraphMany(graph, repoRoot, [pattern], opts)[0];
}

