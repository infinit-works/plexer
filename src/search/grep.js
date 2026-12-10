import { readdirSync, realpathSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { assertPrefixIndexed } from "../context/scopes.js";
import { computeInDegree } from "../context/symbol-query.js";
import { tryLstatSync, tryRealpath } from "../util/fs.js";
import { isNestedFixtureSubprojectPath, isTestPath, normalizePathPrefix, pathUnderPrefix, pushMap, toPosixPath } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import { MAX_SOURCE_READ_BYTES, escapeRegExp, isHiddenDotPath, isOutsideRelativePath, isSensitivePath, resolveSafeRepoFile, spanRange } from "../util/spans.js";
import { compileSafeUserRegex, findIgnoredMatchDirs } from "./user-regexp.js";

const DEFAULT_MAX_HITS = 120;
const DEFAULT_MAX_HITS_PER_SYMBOL = 8;
const MAX_HIT_TEXT = 160;
const MAX_GREP_TEXT_CACHE_BYTES = 24 * 1024 * 1024;
const DISK_FALLBACK_MAX_FILES = 200;
const DISK_FALLBACK_SKIP_DIRS = new Set([".git", "node_modules", "plexer", ".cache", ".hg", ".svn"]);
const BINARY_OR_BUNDLE_EXTS = new Set([
    ".wasm", ".sqlite", ".db", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".tar", ".gz", ".bz2", ".xz", ".7z",
    ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".wav", ".pyc", ".o", ".a", ".so", ".dylib", ".dll", ".exe", ".bin", ".lock", ".map",
]);
const FIXTURE_GREP_RE = /(?:^|\/)(?:fixtures?|__fixtures__|testdata)\//i;

function isSkippedGrepArtifactPath(relPath, inPrefixes) {
    if (!relPath) return true;
    const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    const lower = norm.toLowerCase();
    if (BINARY_OR_BUNDLE_EXTS.has(extname(lower)) || lower.endsWith(".min.js") || lower.endsWith(".min.css")) return true;
    const explicit = inPrefixes.length > 0 && inPrefixes.some((p) => pathUnderPrefix(norm, p));
    return !explicit && (isNestedFixtureSubprojectPath(norm) || FIXTURE_GREP_RE.test(norm));
}

function enclosingSymbol(symbols, line) {
    let found = null, bestSpan = Infinity;
    for (const s of symbols) {
        if (s.start > line) break;
        if (line <= s.end && s.end - s.start <= bestSpan) { bestSpan = s.end - s.start; found = s.node; }
    }
    return found;
}

function toSymbolRef(n) {
    const hash = n.id.indexOf("#");
    return { id: n.id, name: hash >= 0 ? n.id.slice(hash + 1) : n.name, kind: n.kind, path: n.path, span: n.span };
}

function getOrBuildGrepSymbolIndex(graph, inPrefix) {
    if (typeof graph._getGrepSymbolIndex === "function") return graph._getGrepSymbolIndex(inPrefix);
    if (inPrefix === undefined && graph._grepSymbolIndex && graph._grepNodeLen === graph.nodes.length) return graph._grepSymbolIndex;
    const fileNodes = [], symbolsByPath = new Map();
    for (const n of graph.nodes) {
        if (inPrefix !== undefined && !pathUnderPrefix(n.path, inPrefix)) continue;
        if (n.kind === "file") { fileNodes.push(n); continue; }
        const b = spanRange(n.span);
        if (b) pushMap(symbolsByPath, n.path, { node: n, start: b.start, end: b.end });
    }
    for (const syms of symbolsByPath.values()) syms.sort((a, b) => (a.start - b.start) || ((a.end - a.start) - (b.end - b.start)));
    if (inPrefix === undefined) {
        Object.defineProperty(graph, "_grepSymbolIndex", { value: { fileNodes, symbolsByPath }, enumerable: false, configurable: true, writable: true });
        Object.defineProperty(graph, "_grepNodeLen", { value: graph.nodes.length, enumerable: false, configurable: true, writable: true });
    }
    return { fileNodes, symbolsByPath };
}

function getOrInitGraphMapCache(graph, slotKey, stampKey, stampValue) {
    if (graph[slotKey] && graph[stampKey] === stampValue) return graph[slotKey];
    const cache = new Map();
    Object.defineProperty(graph, slotKey, { value: cache, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(graph, stampKey, { value: stampValue, enumerable: false, configurable: true, writable: true });
    return cache;
}

function deleteCachedGrepText(textCache, filePath) {
    const prev = textCache.get(filePath);
    if (!prev) return;
    textCache.delete(filePath);
    textCache._bytes = Math.max(0, (textCache._bytes || 0) - (prev.bytes || 0));
}

function readCachedGrepFileText(filePath, safe, textCache, maxCacheBytes = MAX_GREP_TEXT_CACHE_BYTES) {
    const st = safe.stat;
    const cached = textCache.get(filePath);
    if (cached !== undefined && st && st.mtimeMs === cached.mtimeMs && st.ctimeMs === cached.ctimeMs && st.size === cached.size) {
        textCache.delete(filePath);
        textCache.set(filePath, cached);
        return cached.text;
    }
    let text = null;
    try { text = st ? readSourceFile(safe.realFile) : null; } catch { text = null; }
    deleteCachedGrepText(textCache, filePath);
    const bytes = typeof text === "string" ? Buffer.byteLength(text, "utf8") : 0;
    const cap = Number.isFinite(maxCacheBytes) && maxCacheBytes >= 0 ? maxCacheBytes : MAX_GREP_TEXT_CACHE_BYTES;
    if (bytes <= cap) {
        let total = textCache._bytes || 0;
        while (textCache.size > 0 && total + bytes > cap) {
            const oldestKey = textCache.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = textCache.get(oldestKey);
            textCache.delete(oldestKey);
            total = Math.max(0, total - (oldest?.bytes || 0));
        }
        textCache.set(filePath, { mtimeMs: st ? st.mtimeMs : -1, ctimeMs: st ? st.ctimeMs : -1, size: st ? st.size : -1, bytes, text });
        textCache._bytes = total + bytes;
    }
    return text;
}

function recordMatchedFileLines(file, lines, ctx) {
    const filePath = file.path;
    let symbols = null, totalMatchedLines = 0;
    const maxCount = ctx.maxCount > 0 ? ctx.maxCount : Infinity;
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        if (!(ctx.isSimpleFixed ? raw.includes(ctx.pattern) : ctx.regex.test(raw))) continue;
        totalMatchedLines++;
        symbols ??= ctx.symbolsByPath.get(filePath) ?? [];
        const sym = enclosingSymbol(symbols, i + 1);
        const key = sym ? sym.id : `file:${filePath}`;
        let group = ctx.groups.get(key);
        if (!group) {
            const deg = sym ? (ctx.inDegree.get(sym.id) ?? 0) : (ctx.inDegree.get(file.id) ?? ctx.inDegree.get(filePath) ?? 0);
            group = { symbol: sym ? toSymbolRef(sym) : null, path: filePath, inDegree: deg, hits: [], omittedHits: 0 };
            ctx.groups.set(key, group);
        }
        if (group.hits.length >= ctx.maxHitsPerSymbol) {
            group.omittedHits = (group.omittedHits ?? 0) + 1;
        } else {
            const trimmed = raw.trim();
            group.hits.push({ line: i + 1, text: trimmed.length > MAX_HIT_TEXT ? trimmed.slice(0, MAX_HIT_TEXT) : trimmed });
        }
        if (totalMatchedLines >= maxCount) break;
    }
    if (totalMatchedLines > 0) {
        ctx.fileHits.set(filePath, { path: filePath, hits: totalMatchedLines, inDegree: ctx.inDegree.get(file.id) ?? ctx.inDegree.get(filePath) ?? 0 });
    }
    return { totalMatchedLines, fileHasHit: totalMatchedLines > 0 };
}

function classifyRejectedGrepPath(filePath, absRoot, realRoot) {
    if (!filePath || typeof filePath !== "string") return "blocked";
    const absFile = resolve(absRoot, filePath);
    const rel = relative(absRoot, absFile);
    if (isOutsideRelativePath(rel) || isSensitivePath(rel) || isHiddenDotPath(rel)) return "blocked";
    if (!tryLstatSync(absFile)) return "unreadable";
    try {
        const realRel = relative(realRoot, realpathSync(absFile));
        if (isOutsideRelativePath(realRel) || isSensitivePath(realRel) || isHiddenDotPath(realRel)) return "blocked";
    } catch { return "unreadable"; }
    return "unreadable";
}

function resolveGrepSafePath(filePath, absRoot, realRoot, safePathCache, textCache, maxBytes = MAX_SOURCE_READ_BYTES) {
    const cached = safePathCache?.get(filePath);
    if (cached) {
        if (cached.absFile === cached.realFile) {
            const lst = tryLstatSync(cached.absFile);
            if (lst && !lst.isSymbolicLink() && lst.isFile() && lst.size <= maxBytes) return { status: "ok", safe: { ...cached, stat: lst } };
            safePathCache.delete(filePath);
            deleteCachedGrepText(textCache, filePath);
            if (lst && !lst.isSymbolicLink() && lst.isFile() && lst.size > maxBytes) return { status: "unreadable", safe: null };
        } else {
            safePathCache.delete(filePath);
        }
    }
    const safe = resolveSafeRepoFile(absRoot, realRoot, filePath, { maxBytes });
    if (safe) {
        if (cached && safe.realFile !== cached.realFile) deleteCachedGrepText(textCache, filePath);
        safePathCache?.set(filePath, { absFile: safe.absFile, realFile: safe.realFile, rel: safe.rel, realRel: safe.realRel });
        return { status: "ok", safe };
    }
    deleteCachedGrepText(textCache, filePath);
    return { status: classifyRejectedGrepPath(filePath, absRoot, realRoot), safe: null };
}

function collectUnindexedDiskFiles(absRoot, realRoot, prefix, extSet, maxFileBytes) {
    const absTarget = resolve(absRoot, prefix);
    const rel = relative(absRoot, absTarget);
    if (isOutsideRelativePath(rel) || isSensitivePath(rel) || isHiddenDotPath(rel)) return { existsOnDisk: false, files: [] };
    const lst = tryLstatSync(absTarget);
    if (!lst || lst.isSymbolicLink()) return { existsOnDisk: false, files: [] };
    const realTarget = tryRealpath(absTarget);
    if (!realTarget || isOutsideRelativePath(relative(realRoot, realTarget))) return { existsOnDisk: false, files: [] };

    if (lst.isFile()) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, prefix, { maxBytes: maxFileBytes });
        if (!safe) return { existsOnDisk: true, files: [] };
        const norm = toPosixPath(safe.rel);
        const ext = extname(norm).toLowerCase();
        if (BINARY_OR_BUNDLE_EXTS.has(ext) || (extSet && !extSet.has(ext))) return { existsOnDisk: true, files: [] };
        return { existsOnDisk: true, files: [{ id: norm, kind: "file", path: norm }] };
    }
    if (!lst.isDirectory()) return { existsOnDisk: false, files: [] };

    const files = [];
    const queue = [{ dir: absTarget, depth: 0 }];
    let qHead = 0;
    while (qHead < queue.length && files.length < DISK_FALLBACK_MAX_FILES) {
        const { dir, depth } = queue[qHead++];
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const ent of entries) {
            if (files.length >= DISK_FALLBACK_MAX_FILES) break;
            if (ent.name.startsWith(".") || DISK_FALLBACK_SKIP_DIRS.has(ent.name) || ent.isSymbolicLink()) continue;
            const full = join(dir, ent.name);
            const relPosix = toPosixPath(relative(absRoot, full));
            if (isSensitivePath(relPosix) || isHiddenDotPath(relPosix)) continue;
            if (ent.isDirectory()) {
                if (depth < 8) queue.push({ dir: full, depth: depth + 1 });
            } else if (ent.isFile()) {
                const ext = extname(relPosix).toLowerCase();
                if (BINARY_OR_BUNDLE_EXTS.has(ext) || relPosix.endsWith(".min.js") || relPosix.endsWith(".min.css")) continue;
                if (extSet && !extSet.has(ext)) continue;
                files.push({ id: relPosix, kind: "file", path: relPosix });
            }
        }
    }
    return { existsOnDisk: true, files };
}

function rankGrepSymbolNameMatch(group, candTerms) {
    if (!group.symbol?.name || candTerms.length === 0) return 2;
    const lower = group.symbol.name.toLowerCase();
    const sep = Math.max(lower.lastIndexOf("."), lower.lastIndexOf(":"), lower.lastIndexOf("#"));
    const bare = sep >= 0 ? lower.slice(sep + 1) : lower;
    let best = 2;
    for (const term of candTerms) {
        if (lower === term || bare === term) return 0;
        if (bare.includes(term)) best = 1;
    }
    return best;
}

function buildGrepContextBlocks(group, fileLines, beforeLines, afterLines, candTerms, explicitWide = false) {
    const symSpan = group.symbol ? spanRange(group.symbol.span) : null;
    const widen = explicitWide && (beforeLines > 4 || afterLines > 4);
    const minLine = !widen && symSpan ? Math.max(1, symSpan.start) : 1;
    const maxLine = !widen && symSpan ? Math.min(fileLines.length, symSpan.end) : fileLines.length;
    const symSpanLen = symSpan ? maxLine - minLine + 1 : Infinity;
    const fullShort = !widen && symSpanLen <= (rankGrepSymbolNameMatch(group, candTerms) === 0 ? 22 : Math.max(12, Math.max(beforeLines, afterLines) * 3));
    const matchSet = new Set(group.hits.map((h) => h.line));
    const windows = [];
    for (const h of group.hits) {
        const extraAfter = !explicitWide && (fileLines[h.line - 1] ?? "").trim().endsWith("{") ? Math.max(afterLines, 6) : afterLines;
        const wStart = fullShort ? minLine : Math.max(minLine, h.line - beforeLines);
        const wEnd = fullShort ? maxLine : Math.min(maxLine, h.line + extraAfter);
        const last = windows[windows.length - 1];
        if (last && wStart <= last.end + 1) last.end = Math.max(last.end, wEnd);
        else windows.push({ start: wStart, end: wEnd });
    }
    return windows.map((w) => {
        const lines = [];
        for (let ln = w.start; ln <= w.end; ln++) {
            const raw = fileLines[ln - 1] ?? "";
            lines.push({ line: ln, text: raw.length > MAX_HIT_TEXT ? raw.slice(0, MAX_HIT_TEXT) : raw, isMatch: matchSet.has(ln) });
        }
        return { start: w.start, end: w.end, lines };
    });
}

function normalizeListArg(raw, mapFn) {
    if (!raw) return [];
    const items = Array.isArray(raw) ? raw : String(raw).split(",");
    const out = [];
    for (const item of items) {
        for (const part of String(item ?? "").split(",")) {
            const mapped = mapFn(part);
            if (mapped) out.push(mapped);
        }
    }
    return [...new Set(out)];
}

function isBreFollowedByOperand(pattern, nextIdx) {
    if (nextIdx >= pattern.length) return false;
    const next = pattern[nextIdx];
    if (next === ")" || next === "|") return false;
    return !(next === "\\" && pattern[nextIdx + 1] === "|");
}

function skipCharClass(pattern, startIdx) {
    for (let i = startIdx + 1; i < pattern.length; i++) {
        if (pattern[i] === "\\" && i + 1 < pattern.length) { i++; continue; }
        if (pattern[i] === "]") return i + 1;
    }
    return pattern.length;
}

function normalizeBreAlternation(pattern) {
    // Agents often pass GNU BRE `foo\|bar`; if no unescaped `|` exists outside `[...]`, convert valid `\|` to `|`.
    if (!pattern || !pattern.includes("\\|")) return pattern;
    const convertAt = [];
    let prevOperand = false;
    for (let i = 0; i < pattern.length;) {
        const ch = pattern[i];
        if (ch === "[") { i = skipCharClass(pattern, i); prevOperand = true; continue; }
        if (ch === "|") return pattern;
        if (ch === "\\" && i + 1 < pattern.length) {
            const isBrePipe = pattern[i + 1] === "|";
            if (isBrePipe && prevOperand && isBreFollowedByOperand(pattern, i + 2)) convertAt.push(i);
            prevOperand = !isBrePipe;
            i += 2;
            continue;
        }
        prevOperand = ch !== "(";
        i++;
    }
    if (convertAt.length === 0) return pattern;
    let out = "", cursor = 0;
    for (const pos of convertAt) {
        out += `${pattern.slice(cursor, pos)}|`;
        cursor = pos + 2;
    }
    return out + pattern.slice(cursor);
}

function compileGrepPatternSpec(entry, opts) {
    const isObj = entry && typeof entry === "object";
    const rawPattern = isObj ? String(entry.pattern ?? "") : String(entry ?? "");
    const fixed = isObj && entry.fixed !== undefined ? Boolean(entry.fixed) : Boolean(opts.fixed);
    const pattern = fixed ? rawPattern : normalizeBreAlternation(rawPattern);
    const ignoreCase = isObj && entry.ignoreCase !== undefined ? Boolean(entry.ignoreCase) : Boolean(opts.ignoreCase);
    const wordRegexp = isObj && entry.wordRegexp !== undefined ? Boolean(entry.wordRegexp) : Boolean(opts.wordRegexp);
    const base = fixed ? escapeRegExp(pattern) : pattern;
    const regex = compileSafeUserRegex(wordRegexp ? `(?<![A-Za-z0-9_])(?:${base})(?![A-Za-z0-9_])` : base, ignoreCase ? "im" : "m");
    return { pattern, fixed, ignoreCase, wordRegexp, regex, isSimpleFixed: Boolean(fixed && !ignoreCase && !wordRegexp), regexFallbackNote: isObj ? entry.regexFallbackNote : undefined };
}

function finalizeSingleGrepResult(spec, st, fileNodes, ctx) {
    const { repoRoot, truncatedFiles, maxHits, explicitContext, baseBefore, baseAfter, sourceOpt, skipIgnoredScan } = ctx;
    const candTerms = (spec.fixed ? [spec.pattern] : spec.pattern.split(/\\?\||\|/))
        .map((t) => t.replace(/^(?:\\b|\\\.|[.:#^$\s])+|(?:\\b|\\\.|[.:#$()\s])+$/g, "").toLowerCase())
        .filter((t) => t.length >= 2);
    const sorted = [...st.groups.values()].sort(
        (a, b) => Number(isTestPath(a.path)) - Number(isTestPath(b.path)) || rankGrepSymbolNameMatch(a, candTerms) - rankGrepSymbolNameMatch(b, candTerms) || b.inDegree - a.inDegree || a.path.localeCompare(b.path),
    );
    const nonTest = sorted.filter((g) => !isTestPath(g.path)).length || sorted.length;
    const autoCtx = !sourceOpt && baseBefore === 0 && baseAfter === 0 ? 0 : (nonTest <= 4 ? 2 : (nonTest <= 8 ? 1 : 0));
    const beforeLines = explicitContext ? baseBefore : autoCtx;
    const afterLines = explicitContext ? baseAfter : autoCtx;
    const keptGroups = [];
    let collected = 0, truncatedHits = 0;
    for (const g of sorted) {
        if (collected >= maxHits) { truncatedHits += g.hits.length + (g.omittedHits ?? 0); continue; }
        const rem = maxHits - collected;
        if (g.hits.length > rem) {
            const drop = g.hits.length - rem;
            g.hits = g.hits.slice(0, rem);
            g.omittedHits = (g.omittedHits ?? 0) + drop;
            truncatedHits += drop;
        }
        collected += g.hits.length;
        const fileLines = st.linesByPath && g.hits.length > 0 && (beforeLines > 0 || afterLines > 0) ? st.linesByPath.get(g.path) : null;
        if (fileLines) g.contextBlocks = buildGrepContextBlocks(g, fileLines, beforeLines, afterLines, candTerms, explicitContext);
        keptGroups.push(g);
    }
    const files = [...st.fileHits.values()].sort(
        (a, b) => Number(isTestPath(a.path)) - Number(isTestPath(b.path)) || b.inDegree - a.inDegree || b.hits - a.hits || a.path.localeCompare(b.path),
    );
    const ignoredDirs = st.totalMatchedLines === 0 && repoRoot && !skipIgnoredScan
        ? findIgnoredMatchDirs(repoRoot, (text) => (spec.isSimpleFixed ? text.includes(spec.pattern) : spec.regex.test(st.hasDollarAnchor && text.includes("\r") ? text.replace(/\r\n/g, "\n") : text)))
        : [];
    return {
        pattern: spec.pattern, filesSearched: fileNodes.length, totalHits: st.totalMatchedLines, groups: keptGroups, files,
        truncated: { files: truncatedFiles, hits: truncatedHits },
        ...(ignoredDirs.length > 0 ? { ignoredDirs } : {}),
        ...(spec.regexFallbackNote ? { regexFallbackNote: spec.regexFallbackNote } : {}),
    };
}

export function grepGraphMany(graph, repoRoot, patterns, opts = {}) {
    const specs = (Array.isArray(patterns) ? patterns : [patterns]).map((p) => compileGrepPatternSpec(p, opts));
    const maxHits = opts.maxHits ?? DEFAULT_MAX_HITS;
    const maxHitsPerSymbol = opts.maxHitsPerSymbol ?? DEFAULT_MAX_HITS_PER_SYMBOL;
    const maxCount = Number.isInteger(opts.maxCount) && opts.maxCount > 0 ? opts.maxCount : 0;
    const hasSym = opts.context !== undefined && opts.context !== null;
    const hasBef = opts.beforeContext !== undefined && opts.beforeContext !== null;
    const hasAft = opts.afterContext !== undefined && opts.afterContext !== null;
    const explicitContext = hasSym || hasBef || hasAft;
    const symCtx = Math.min(60, Math.max(0, Number(opts.context ?? (opts.source ? 2 : 0)) || 0));
    const baseBefore = hasBef ? Math.min(60, Math.max(0, Number(opts.beforeContext) || 0)) : (hasAft && !hasSym ? 0 : symCtx);
    const baseAfter = hasAft ? Math.min(60, Math.max(0, Number(opts.afterContext) || 0)) : (hasBef && !hasSym ? 0 : symCtx);
    const inDegree = computeInDegree(graph);
    const inPrefixes = normalizeListArg(opts.in, normalizePathPrefix);
    const inPrefix = inPrefixes.length === 0 ? undefined : (inPrefixes.length === 1 ? inPrefixes[0] : inPrefixes);
    const extList = normalizeListArg(opts.ext ?? opts.exts, (s) => { const c = s.trim().toLowerCase(); return c ? (c.startsWith(".") ? c : `.${c}`) : ""; });
    const extSet = extList.length > 0 ? new Set(extList) : null;
    const maxFileBytes = Number(opts.maxFileBytes) > 0 ? Math.min(Number(opts.maxFileBytes), MAX_SOURCE_READ_BYTES) : MAX_SOURCE_READ_BYTES;
    const absRoot = resolve(repoRoot);
    const realRoot = tryRealpath(absRoot) ?? absRoot;

    const diskFallbackFiles = [];
    for (const p of inPrefixes) {
        if (graph.nodes.some((n) => pathUnderPrefix(n.path, p))) continue;
        const disk = repoRoot ? collectUnindexedDiskFiles(absRoot, realRoot, p, extSet, maxFileBytes) : { existsOnDisk: false, files: [] };
        if (disk.existsOnDisk) diskFallbackFiles.push(...disk.files);
        else assertPrefixIndexed(graph, p);
    }

    const { fileNodes: rawFileNodes, symbolsByPath } = getOrBuildGrepSymbolIndex(graph, inPrefix);
    const seenPaths = new Set(rawFileNodes.map((n) => n.path));
    const mergedRaw = diskFallbackFiles.length > 0
        ? [...rawFileNodes, ...diskFallbackFiles.filter((f) => !seenPaths.has(f.path))]
        : rawFileNodes;
    const extFiltered = extSet ? mergedRaw.filter((n) => extSet.has(extname(n.path).toLowerCase())) : mergedRaw;
    const fileNodes = opts.skipGeneratedAndFixtures ? extFiltered.filter((n) => !isSkippedGrepArtifactPath(n.path, inPrefixes)) : extFiltered;

    const textCache = getOrInitGraphMapCache(graph, "_grepFileTextCache", "_grepFileTextStamp", `${repoRoot}\0${graph.nodes.length}`);
    const safePathCache = getOrInitGraphMapCache(graph, "_grepSafePathCache", "_grepSafePathStamp", `${absRoot}\0${realRoot}\0${graph.nodes.length}`);
    const needLinesByPath = !opts.filesWithMatches && !opts.countOnly && (baseBefore > 0 || baseAfter > 0 || opts.source);
    const states = specs.map((s) => ({
        isSimpleFixed: s.isSimpleFixed, pattern: s.pattern, regex: s.regex,
        hasDollarAnchor: !s.isSimpleFixed && s.regex.source.includes("$"),
        symbolsByPath, inDegree, maxHitsPerSymbol, maxCount,
        groups: new Map(), fileHits: new Map(), totalMatchedLines: 0,
        linesByPath: needLinesByPath ? new Map() : null,
    }));

    const maxTextCacheBytes = Number.isFinite(Number(opts.maxTextCacheBytes)) && Number(opts.maxTextCacheBytes) >= 0
        ? Number(opts.maxTextCacheBytes)
        : MAX_GREP_TEXT_CACHE_BYTES;
    let truncatedFiles = 0;
    for (const file of fileNodes) {
        const resolved = resolveGrepSafePath(file.path, absRoot, realRoot, safePathCache, textCache, maxFileBytes);
        if (resolved.status !== "ok") { if (resolved.status === "unreadable") truncatedFiles++; continue; }
        const text = readCachedGrepFileText(file.path, resolved.safe, textCache, maxTextCacheBytes);
        if (text === null) { truncatedFiles++; continue; }
        let lines = null;
        const hasCr = text.includes("\r");
        for (const st of states) {
            if (!(hasCr && st.hasDollarAnchor) && (st.isSimpleFixed ? !text.includes(st.pattern) : !st.regex.test(text))) continue;
            if (lines === null) {
                lines = text.split(/\r?\n/);
                if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
            }
            const matched = recordMatchedFileLines(file, lines, st);
            st.totalMatchedLines += matched.totalMatchedLines;
            if (matched.fileHasHit && st.linesByPath) st.linesByPath.set(file.path, lines);
        }
    }

    const skipIgnoredScan = Boolean(opts.skipIgnoredScan || (specs.length >= 2 && !opts.includeIgnoredDirsOnMultiHit && states.some((s) => s.totalMatchedLines > 0)));
    const scopeLabel = inPrefix ? (Array.isArray(inPrefix) ? inPrefix.join(",") : inPrefix) : undefined;
    const finCtx = { repoRoot, truncatedFiles, maxHits, explicitContext, baseBefore, baseAfter, sourceOpt: opts.source, skipIgnoredScan };
    return specs.map((spec, idx) => {
        const res = finalizeSingleGrepResult(spec, states[idx], fileNodes, finCtx);
        return scopeLabel ? { ...res, scope: scopeLabel } : res;
    });
}

export const grepGraph = (graph, repoRoot, pattern, opts = {}) => grepGraphMany(graph, repoRoot, [pattern], opts)[0];
