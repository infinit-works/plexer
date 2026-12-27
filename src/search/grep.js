import { readdirSync, realpathSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { assertPrefixIndexed } from "../context/scopes.js";
import { computeInDegree } from "../context/symbol-query.js";
import { tryLstatSync, tryRealpath } from "../util/fs.js";
import {
    isNestedFixtureSubprojectPath,
    isTestPath,
    normalizePathPrefix,
    pathUnderPrefix,
    pushMap,
    toPosixPath,
    isSensitivePath,
} from "../util/paths.js";
import { readSourceFileCached as readSourceFile } from "../util/read-cache.js";
import {
    MAX_SOURCE_READ_BYTES,
    computeLineStarts,
    escapeRegExp,
    isHiddenDotPath,
    isOutsideRelativePath,
    offsetToLine,
    resolveSafeRepoFile,
    spanRange,
} from "../util/spans.js";
import { compileSafeUserRegex, findIgnoredMatchDirs } from "./user-regexp.js";

const DEFAULT_MAX_HITS = 120;
const DEFAULT_MAX_HITS_PER_SYMBOL = 8;
const MAX_HIT_TEXT = 160;
const MAX_GREP_TEXT_CACHE_BYTES = 24 * 1024 * 1024;
const DISK_FALLBACK_MAX_FILES = 200;
const DISK_FALLBACK_SKIP_DIRS = new Set([".git", "node_modules", "plexer", ".cache", ".hg", ".svn"]);
const BINARY_OR_BUNDLE_EXTS = new Set([
    ".wasm",
    ".sqlite",
    ".db",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".ico",
    ".pdf",
    ".zip",
    ".tar",
    ".gz",
    ".bz2",
    ".xz",
    ".7z",
    ".woff",
    ".woff2",
    ".ttf",
    ".otf",
    ".eot",
    ".mp3",
    ".mp4",
    ".wav",
    ".pyc",
    ".o",
    ".a",
    ".so",
    ".dylib",
    ".dll",
    ".exe",
    ".bin",
    ".lock",
    ".map",
]);
const FIXTURE_GREP_RE = /(?:^|\/)(?:fixtures?|__fixtures__|testdata)\//i;

function isSkippedGrepArtifactPath(relPath, inPrefixes) {
    if (!relPath) return true;
    const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    const lower = norm.toLowerCase();
    if (BINARY_OR_BUNDLE_EXTS.has(extname(lower)) || lower.endsWith(".min.js") || lower.endsWith(".min.css"))
        return true;
    const explicit = inPrefixes.length > 0 && inPrefixes.some((p) => pathUnderPrefix(norm, p));
    return !explicit && (isNestedFixtureSubprojectPath(norm) || FIXTURE_GREP_RE.test(norm));
}

function enclosingSymbol(symbols, line) {
    let found = null,
        bestSpan = Infinity;
    for (const s of symbols) {
        if (s.start > line) break;
        if (line <= s.end && s.end - s.start <= bestSpan) {
            bestSpan = s.end - s.start;
            found = s.node;
        }
    }
    return found;
}

function toSymbolRef(n) {
    const hash = n.id.indexOf("#");
    return { id: n.id, name: hash >= 0 ? n.id.slice(hash + 1) : n.name, kind: n.kind, path: n.path, span: n.span };
}

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function graphCacheStamp(graph) {
    const nodes = graph?.nodes ?? [];
    const edges = graph?.edges ?? [];
    return `${nodes.length}\0${edges.length}\0${graph?.meta?.builtAt ?? ""}\0${nodes[0]?.id ?? ""}\0${nodes[nodes.length - 1]?.id ?? ""}`;
}

function getOrBuildGrepSymbolIndex(graph, inPrefix) {
    if (typeof graph._getGrepSymbolIndex === "function") return graph._getGrepSymbolIndex(inPrefix);
    const stamp = graphCacheStamp(graph);
    if (inPrefix === undefined && graph._grepSymbolIndex && graph._grepNodeStamp === stamp)
        return graph._grepSymbolIndex;
    const fileNodes = [],
        symbolsByPath = new Map();
    for (const n of graph.nodes) {
        if (inPrefix !== undefined && !pathUnderPrefix(n.path, inPrefix)) continue;
        if (n.kind === "file") {
            fileNodes.push(n);
            continue;
        }
        const b = spanRange(n.span);
        if (b) pushMap(symbolsByPath, n.path, { node: n, start: b.start, end: b.end });
    }
    for (const syms of symbolsByPath.values())
        syms.sort((a, b) => a.start - b.start || a.end - a.start - (b.end - b.start));
    if (inPrefix === undefined) {
        Object.defineProperty(graph, "_grepSymbolIndex", {
            value: { fileNodes, symbolsByPath },
            enumerable: false,
            configurable: true,
            writable: true,
        });
        Object.defineProperty(graph, "_grepNodeStamp", {
            value: stamp,
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
    return { fileNodes, symbolsByPath };
}

function getOrInitGraphMapCache(graph, slotKey, stampKey, stampValue) {
    if (graph[slotKey] && graph[stampKey] === stampValue) return graph[slotKey];
    const cache = new Map();
    Object.defineProperty(graph, slotKey, { value: cache, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(graph, stampKey, {
        value: stampValue,
        enumerable: false,
        configurable: true,
        writable: true,
    });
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
    if (
        cached !== undefined &&
        st &&
        st.dev === cached.dev &&
        st.ino === cached.ino &&
        st.mtimeMs === cached.mtimeMs &&
        st.ctimeMs === cached.ctimeMs &&
        st.size === cached.size
    ) {
        textCache.delete(filePath);
        textCache.set(filePath, cached);
        return cached.text;
    }
    let text = null;
    try {
        text = st ? readSourceFile(safe.realFile, st) : null;
    } catch {
        text = null;
    }
    deleteCachedGrepText(textCache, filePath);
    if (text === null) return null;
    const bytes = Buffer.byteLength(text, "utf8");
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
        textCache.set(filePath, {
            dev: st?.dev,
            ino: st?.ino,
            mtimeMs: st?.mtimeMs,
            ctimeMs: st?.ctimeMs,
            size: st?.size,
            bytes,
            text,
        });
        textCache._bytes = total + bytes;
    }
    return text;
}

function pushGrepHitAtLine(file, lineNum, rawText, ctx) {
    const filePath = file.path;
    const symbols = ctx.symbolsByPath.get(filePath) ?? [];
    const sym = enclosingSymbol(symbols, lineNum);
    const key = sym ? sym.id : `file:${filePath}`;
    let group = ctx.groups.get(key);
    if (!group) {
        const deg = sym
            ? (ctx.inDegree.get(sym.id) ?? 0)
            : (ctx.inDegree.get(file.id) ?? ctx.inDegree.get(filePath) ?? 0);
        group = { symbol: sym ? toSymbolRef(sym) : null, path: filePath, inDegree: deg, hits: [], omittedHits: 0 };
        ctx.groups.set(key, group);
    }
    if (group.hits.length >= ctx.maxHitsPerSymbol) {
        group.omittedHits = (group.omittedHits ?? 0) + 1;
    } else {
        const trimmed = rawText.trim();
        const isTruncated = trimmed.length > MAX_HIT_TEXT;
        group.hits.push({
            line: lineNum,
            text: isTruncated ? trimmed.slice(0, MAX_HIT_TEXT) : trimmed,
            ...(isTruncated ? { truncated: true } : {}),
        });
    }
}

function recordMatchedFileLines(file, lines, ctx, rawText = null) {
    const filePath = file.path;
    let totalMatchedLines = 0;
    const maxCount = ctx.maxCount > 0 ? ctx.maxCount : Infinity;
    if (ctx.isMultiline && rawText !== null) {
        const normText = rawText.includes("\r") ? rawText.replace(/\r\n/g, "\n") : rawText;
        const starts = computeLineStarts(normText);
        if (ctx.isSimpleFixed) {
            let pos = 0;
            while (pos <= normText.length) {
                const idx = normText.indexOf(ctx.pattern, pos);
                if (idx === -1) break;
                const lineNum = offsetToLine(starts, idx);
                totalMatchedLines++;
                pushGrepHitAtLine(file, lineNum, lines[lineNum - 1] ?? "", ctx);
                if (totalMatchedLines >= maxCount) break;
                pos = idx + Math.max(1, ctx.pattern.length);
            }
        } else {
            const gFlags = ctx.regex.flags.includes("g") ? ctx.regex.flags : `${ctx.regex.flags}g`;
            const gre = new RegExp(ctx.regex.source, gFlags);
            let m;
            while ((m = gre.exec(normText)) !== null) {
                const lineNum = offsetToLine(starts, m.index);
                totalMatchedLines++;
                pushGrepHitAtLine(file, lineNum, lines[lineNum - 1] ?? "", ctx);
                if (totalMatchedLines >= maxCount) break;
                if (m[0].length === 0) gre.lastIndex++;
            }
        }
    } else {
        for (let i = 0; i < lines.length; i++) {
            const raw = lines[i];
            if (!(ctx.isSimpleFixed ? raw.includes(ctx.pattern) : ctx.regex.test(raw))) continue;
            totalMatchedLines++;
            pushGrepHitAtLine(file, i + 1, raw, ctx);
            if (totalMatchedLines >= maxCount) break;
        }
    }
    if (totalMatchedLines > 0) {
        ctx.fileHits.set(filePath, {
            path: filePath,
            hits: totalMatchedLines,
            inDegree: ctx.inDegree.get(file.id) ?? ctx.inDegree.get(filePath) ?? 0,
        });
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
    } catch {
        return "unreadable";
    }
    return "unreadable";
}

function areAncestorsSafeDirs(absRoot, absFile, verifiedDirs) {
    let cur = dirname(absFile);
    const pending = [];
    while (cur !== absRoot) {
        if (verifiedDirs?.has(cur)) {
            const ok = verifiedDirs.get(cur);
            for (const p of pending) verifiedDirs.set(p, ok);
            return ok;
        }
        const st = tryLstatSync(cur);
        if (!st || st.isSymbolicLink() || !st.isDirectory()) {
            if (verifiedDirs) {
                verifiedDirs.set(cur, false);
                for (const p of pending) verifiedDirs.set(p, false);
            }
            return false;
        }
        pending.push(cur);
        const parent = dirname(cur);
        if (parent === cur) {
            if (verifiedDirs) for (const p of pending) verifiedDirs.set(p, false);
            return false;
        }
        cur = parent;
    }
    if (verifiedDirs) for (const p of pending) verifiedDirs.set(p, true);
    return true;
}

function resolveGrepSafePath(
    filePath,
    absRoot,
    realRoot,
    safePathCache,
    textCache,
    maxBytes = MAX_SOURCE_READ_BYTES,
    verifiedDirs = null,
) {
    const cached = safePathCache?.get(filePath);
    if (cached) {
        if (
            cached.absFile === cached.realFile &&
            absRoot === realRoot &&
            areAncestorsSafeDirs(absRoot, cached.absFile, verifiedDirs)
        ) {
            const lst = tryLstatSync(cached.absFile);
            if (lst && !lst.isSymbolicLink() && lst.isFile() && lst.size <= maxBytes)
                return { status: "ok", safe: { ...cached, stat: lst } };
            safePathCache.delete(filePath);
            deleteCachedGrepText(textCache, filePath);
            if (lst && !lst.isSymbolicLink() && lst.isFile() && lst.size > maxBytes)
                return { status: "unreadable", safe: null };
        } else {
            safePathCache.delete(filePath);
        }
    }
    const safe = resolveSafeRepoFile(absRoot, realRoot, filePath, { maxBytes });
    if (safe) {
        if (cached && safe.realFile !== cached.realFile) deleteCachedGrepText(textCache, filePath);
        safePathCache?.set(filePath, {
            absFile: safe.absFile,
            realFile: safe.realFile,
            rel: safe.rel,
            realRel: safe.realRel,
        });
        return { status: "ok", safe };
    }
    deleteCachedGrepText(textCache, filePath);
    return { status: classifyRejectedGrepPath(filePath, absRoot, realRoot), safe: null };
}

function collectUnindexedDiskFiles(absRoot, realRoot, prefix, extSet, maxFileBytes, existingPaths = null) {
    const absTarget = resolve(absRoot, prefix);
    const rel = relative(absRoot, absTarget);
    if (isOutsideRelativePath(rel) || isSensitivePath(rel) || isHiddenDotPath(rel))
        return { existsOnDisk: false, files: [], truncated: 0 };
    const lst = tryLstatSync(absTarget);
    if (!lst || lst.isSymbolicLink()) return { existsOnDisk: false, files: [], truncated: 0 };
    const realTarget = tryRealpath(absTarget);
    if (!realTarget || isOutsideRelativePath(relative(realRoot, realTarget)))
        return { existsOnDisk: false, files: [], truncated: 0 };

    if (lst.isFile()) {
        const safe = resolveSafeRepoFile(absRoot, realRoot, prefix, { maxBytes: maxFileBytes });
        if (!safe) return { existsOnDisk: true, files: [], truncated: 0 };
        const norm = toPosixPath(safe.rel);
        if (existingPaths?.has(norm)) return { existsOnDisk: true, files: [], truncated: 0 };
        const lower = norm.toLowerCase();
        const ext = extname(lower);
        if (
            BINARY_OR_BUNDLE_EXTS.has(ext) ||
            lower.endsWith(".min.js") ||
            lower.endsWith(".min.css") ||
            (extSet && !extSet.has(ext))
        ) {
            return { existsOnDisk: true, files: [], truncated: 0 };
        }
        return { existsOnDisk: true, files: [{ id: norm, kind: "file", path: norm }], truncated: 0 };
    }
    if (!lst.isDirectory()) return { existsOnDisk: false, files: [], truncated: 0 };

    const files = [];
    const queue = [{ dir: absTarget, depth: 0 }];
    let qHead = 0,
        truncated = 0;
    while (qHead < queue.length) {
        const { dir, depth } = queue[qHead++];
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const ent of entries) {
            if (ent.name.startsWith(".") || DISK_FALLBACK_SKIP_DIRS.has(ent.name) || ent.isSymbolicLink()) continue;
            const full = join(dir, ent.name);
            const relPosix = toPosixPath(relative(absRoot, full));
            if (isSensitivePath(relPosix) || isHiddenDotPath(relPosix)) continue;
            if (ent.isDirectory()) {
                if (depth < 8) queue.push({ dir: full, depth: depth + 1 });
                else truncated++;
            } else if (ent.isFile()) {
                if (existingPaths?.has(relPosix)) continue;
                const lower = relPosix.toLowerCase();
                const ext = extname(lower);
                if (BINARY_OR_BUNDLE_EXTS.has(ext) || lower.endsWith(".min.js") || lower.endsWith(".min.css")) continue;
                if (extSet && !extSet.has(ext)) continue;
                if (files.length >= DISK_FALLBACK_MAX_FILES) {
                    truncated++;
                    continue;
                }
                files.push({ id: relPosix, kind: "file", path: relPosix });
            }
        }
    }
    return { existsOnDisk: true, files, truncated };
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

function buildGrepContextBlocks(group, fileLines, beforeLines, afterLines, candTerms, explicitContext = false) {
    const symSpan = group.symbol ? spanRange(group.symbol.span) : null;
    const widen = explicitContext && (beforeLines > 4 || afterLines > 4);
    const minLine = !widen && symSpan ? Math.max(1, symSpan.start) : 1;
    const maxLine = !widen && symSpan ? Math.min(fileLines.length, symSpan.end) : fileLines.length;
    const symSpanLen = symSpan ? maxLine - minLine + 1 : Infinity;
    const fullShort =
        !explicitContext &&
        !widen &&
        symSpanLen <=
            (rankGrepSymbolNameMatch(group, candTerms) === 0
                ? 22
                : Math.max(12, Math.max(beforeLines, afterLines) * 3));
    const matchSet = new Set(group.hits.map((h) => h.line));
    const windows = [];
    for (const h of group.hits) {
        const extraAfter =
            !explicitContext && (fileLines[h.line - 1] ?? "").trim().endsWith("{")
                ? Math.max(afterLines, 6)
                : afterLines;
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
            lines.push({
                line: ln,
                text: raw.length > MAX_HIT_TEXT ? raw.slice(0, MAX_HIT_TEXT) : raw,
                isMatch: matchSet.has(ln),
            });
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
        if (pattern[i] === "\\" && i + 1 < pattern.length) {
            i++;
            continue;
        }
        if (pattern[i] === "]") return i + 1;
    }
    return pattern.length;
}

export function normalizeBreAlternation(pattern) {
    // Agents often pass GNU BRE `foo\|bar`; if no unescaped `|` exists outside `[...]`, convert valid `\|` to `|`.
    if (!pattern || !pattern.includes("\\|")) return pattern;
    const convertAt = [];
    let prevOperand = false;
    for (let i = 0; i < pattern.length; ) {
        const ch = pattern[i];
        if (ch === "[") {
            i = skipCharClass(pattern, i);
            prevOperand = true;
            continue;
        }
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
    let out = "",
        cursor = 0;
    for (const pos of convertAt) {
        out += `${pattern.slice(cursor, pos)}|`;
        cursor = pos + 2;
    }
    return out + pattern.slice(cursor);
}

function splitTopLevelAlternation(pattern) {
    const parts = [];
    let cur = "";
    for (let i = 0; i < pattern.length; ) {
        const ch = pattern[i];
        if (ch === "[") {
            const end = skipCharClass(pattern, i);
            cur += pattern.slice(i, end);
            i = end;
            continue;
        }
        if (ch === "\\" && i + 1 < pattern.length) {
            if (pattern[i + 1] === "|") {
                parts.push(cur);
                cur = "";
                i += 2;
                continue;
            }
            cur += pattern.slice(i, i + 2);
            i += 2;
            continue;
        }
        if (ch === "|") {
            parts.push(cur);
            cur = "";
            i++;
            continue;
        }
        cur += ch;
        i++;
    }
    parts.push(cur);
    return parts;
}

function compileGrepPatternSpec(entry, opts) {
    const isObj = entry && typeof entry === "object";
    const rawPattern = isObj ? String(entry.pattern ?? "") : String(entry ?? "");
    const fixed = isObj && entry.fixed !== undefined ? Boolean(entry.fixed) : Boolean(opts.fixed);
    const pattern = fixed ? rawPattern : normalizeBreAlternation(rawPattern);
    const ignoreCase = isObj && entry.ignoreCase !== undefined ? Boolean(entry.ignoreCase) : Boolean(opts.ignoreCase);
    const wordRegexp = isObj && entry.wordRegexp !== undefined ? Boolean(entry.wordRegexp) : Boolean(opts.wordRegexp);
    const base = fixed ? escapeRegExp(pattern) : pattern;
    const regex =
        isObj && entry.regex instanceof RegExp
            ? entry.regex
            : compileSafeUserRegex(
                  wordRegexp ? `(?<![A-Za-z0-9_])(?:${base})(?![A-Za-z0-9_])` : base,
                  ignoreCase ? "im" : "m",
              );
    const isSimpleFixed = Boolean(fixed && !ignoreCase && !wordRegexp);
    const isMultiline = isSimpleFixed ? pattern.includes("\n") : /\\n|\\r|\n|\[[^\]]*\\n/.test(regex.source);
    return {
        pattern,
        fixed,
        ignoreCase,
        wordRegexp,
        regex,
        isSimpleFixed,
        isMultiline,
        regexFallbackNote: isObj ? entry.regexFallbackNote : undefined,
    };
}

function finalizeSingleGrepResult(spec, st, fileNodes, ctx) {
    const { repoRoot, truncatedFiles, maxHits, explicitContext, baseBefore, baseAfter, sourceOpt, skipIgnoredScan } =
        ctx;
    const candTerms = (spec.fixed ? [spec.pattern] : splitTopLevelAlternation(spec.pattern))
        .map((t) => t.replace(/^(?:\\b|\\\.|[.:#^$\s])+|(?:\\b|\\\.|[.:#$()\s])+$/g, "").toLowerCase())
        .filter((t) => t.length >= 2);
    const sorted = [...st.groups.values()].sort(
        (a, b) =>
            Number(isTestPath(a.path)) - Number(isTestPath(b.path)) ||
            rankGrepSymbolNameMatch(a, candTerms) - rankGrepSymbolNameMatch(b, candTerms) ||
            b.inDegree - a.inDegree ||
            cmpStr(a.path, b.path),
    );
    const nonTest = sorted.filter((g) => !isTestPath(g.path)).length || sorted.length;
    const autoCtx = !sourceOpt && baseBefore === 0 && baseAfter === 0 ? 0 : nonTest <= 4 ? 2 : nonTest <= 8 ? 1 : 0;
    const beforeLines = explicitContext ? baseBefore : autoCtx;
    const afterLines = explicitContext ? baseAfter : autoCtx;
    const keptGroups = [];
    let collected = 0,
        truncatedHits = 0;
    for (const g of sorted) {
        if (collected >= maxHits) {
            truncatedHits += g.hits.length + (g.omittedHits ?? 0);
            continue;
        }
        const rem = maxHits - collected;
        if (g.hits.length > rem) {
            const drop = g.hits.length - rem;
            g.hits = g.hits.slice(0, rem);
            g.omittedHits = (g.omittedHits ?? 0) + drop;
        }
        collected += g.hits.length;
        truncatedHits += g.omittedHits ?? 0;
        const fileLines =
            st.linesByPath && g.hits.length > 0 && (beforeLines > 0 || afterLines > 0)
                ? st.linesByPath.get(g.path)
                : null;
        if (fileLines)
            g.contextBlocks = buildGrepContextBlocks(g, fileLines, beforeLines, afterLines, candTerms, explicitContext);
        keptGroups.push(g);
    }
    const files = [...st.fileHits.values()].sort(
        (a, b) =>
            Number(isTestPath(a.path)) - Number(isTestPath(b.path)) ||
            b.inDegree - a.inDegree ||
            b.hits - a.hits ||
            cmpStr(a.path, b.path),
    );
    const ignoredDirs =
        st.totalMatchedLines === 0 && repoRoot && !skipIgnoredScan
            ? findIgnoredMatchDirs(repoRoot, (text) =>
                  spec.isSimpleFixed
                      ? text.includes(spec.pattern)
                      : spec.regex.test(st.hasDollarAnchor && text.includes("\r") ? text.replace(/\r\n/g, "\n") : text),
              )
            : [];
    return {
        pattern: spec.pattern,
        filesSearched: fileNodes.length,
        totalHits: st.totalMatchedLines,
        groups: keptGroups,
        files,
        truncated: { files: truncatedFiles, hits: truncatedHits },
        ...(ignoredDirs.length > 0 ? { ignoredDirs } : {}),
        ...(spec.regexFallbackNote ? { regexFallbackNote: spec.regexFallbackNote } : {}),
    };
}

function parseGrepManyOptions(opts) {
    const hasSym = opts.context !== undefined && opts.context !== null;
    const hasBef = opts.beforeContext !== undefined && opts.beforeContext !== null;
    const hasAft = opts.afterContext !== undefined && opts.afterContext !== null;
    const symCtx = Math.min(60, Math.max(0, Number(opts.context ?? (opts.source ? 2 : 0)) || 0));
    const inPrefixes = normalizeListArg(opts.in, normalizePathPrefix);
    const extList = normalizeListArg(opts.ext ?? opts.exts, (s) => {
        const c = s.trim().toLowerCase();
        return c ? (c.startsWith(".") ? c : `.${c}`) : "";
    });
    const hasMaxTextCache =
        opts.maxTextCacheBytes !== undefined &&
        opts.maxTextCacheBytes !== null &&
        opts.maxTextCacheBytes !== "" &&
        typeof opts.maxTextCacheBytes !== "boolean";
    const parsedMaxTextCache = hasMaxTextCache ? Number(opts.maxTextCacheBytes) : NaN;
    return {
        maxHits: opts.maxHits ?? DEFAULT_MAX_HITS,
        maxHitsPerSymbol: opts.maxHitsPerSymbol ?? DEFAULT_MAX_HITS_PER_SYMBOL,
        maxCount: Number.isInteger(opts.maxCount) && opts.maxCount > 0 ? opts.maxCount : 0,
        explicitContext: hasSym || hasBef || hasAft,
        baseBefore: hasBef
            ? Math.min(60, Math.max(0, Number(opts.beforeContext) || 0))
            : hasAft && !hasSym
              ? 0
              : symCtx,
        baseAfter: hasAft ? Math.min(60, Math.max(0, Number(opts.afterContext) || 0)) : hasBef && !hasSym ? 0 : symCtx,
        inPrefixes,
        inPrefix: inPrefixes.length === 0 ? undefined : inPrefixes.length === 1 ? inPrefixes[0] : inPrefixes,
        extSet: extList.length > 0 ? new Set(extList) : null,
        maxFileBytes:
            Number(opts.maxFileBytes) > 0
                ? Math.min(Number(opts.maxFileBytes), MAX_SOURCE_READ_BYTES)
                : MAX_SOURCE_READ_BYTES,
        maxTextCacheBytes:
            Number.isFinite(parsedMaxTextCache) && parsedMaxTextCache >= 0
                ? parsedMaxTextCache
                : MAX_GREP_TEXT_CACHE_BYTES,
    };
}

function collectGrepCandidateFiles(graph, repoRoot, absRoot, realRoot, cfg, skipGeneratedAndFixtures) {
    const { inPrefix, inPrefixes, extSet, maxFileBytes } = cfg;
    const { fileNodes: rawFileNodes, symbolsByPath } = getOrBuildGrepSymbolIndex(graph, inPrefix);
    const seenPaths = new Set(rawFileNodes.map((n) => n.path));
    const diskFallbackFiles = [];
    let diskTruncatedFiles = 0;
    if (inPrefixes.length > 0) {
        const prefixIndexed = new Set();
        for (const n of graph.nodes) {
            if (!n.path) continue;
            for (const p of inPrefixes) {
                if (!prefixIndexed.has(p) && pathUnderPrefix(n.path, p)) prefixIndexed.add(p);
            }
            if (prefixIndexed.size === inPrefixes.length) break;
        }
        for (const p of inPrefixes) {
            const disk = repoRoot
                ? collectUnindexedDiskFiles(absRoot, realRoot, p, extSet, maxFileBytes, seenPaths)
                : { existsOnDisk: false, files: [], truncated: 0 };
            if (disk.existsOnDisk) {
                for (const df of disk.files) {
                    if (!seenPaths.has(df.path)) {
                        seenPaths.add(df.path);
                        diskFallbackFiles.push(df);
                    }
                }
                diskTruncatedFiles += disk.truncated;
            } else if (!prefixIndexed.has(p)) {
                assertPrefixIndexed(graph, p);
            }
        }
    }
    const mergedRaw = diskFallbackFiles.length > 0 ? [...rawFileNodes, ...diskFallbackFiles] : rawFileNodes;
    const extFiltered = extSet ? mergedRaw.filter((n) => extSet.has(extname(n.path).toLowerCase())) : mergedRaw;
    const fileNodes = skipGeneratedAndFixtures
        ? extFiltered.filter((n) => !isSkippedGrepArtifactPath(n.path, inPrefixes))
        : extFiltered;
    return { fileNodes, symbolsByPath, diskTruncatedFiles };
}

function scanGrepFileAgainstStates(file, text, states) {
    let lines = null;
    const hasCr = text.includes("\r");
    for (const st of states) {
        const precheckText = hasCr && (st.hasDollarAnchor || st.isMultiline) ? text.replace(/\r\n/g, "\n") : text;
        if (st.isSimpleFixed ? !precheckText.includes(st.pattern) : !st.regex.test(precheckText)) continue;
        if (lines === null) {
            lines = text.split(/\r?\n/);
            if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
        }
        const matched = recordMatchedFileLines(file, lines, st, text);
        st.totalMatchedLines += matched.totalMatchedLines;
        if (matched.fileHasHit && st.linesByPath) st.linesByPath.set(file.path, lines);
    }
}

export function grepGraphMany(graph, repoRoot, patterns, opts = {}) {
    const specs = (Array.isArray(patterns) ? patterns : [patterns]).map((p) => compileGrepPatternSpec(p, opts));
    const cfg = parseGrepManyOptions(opts);
    const inDegree = computeInDegree(graph);
    const absRoot = resolve(repoRoot);
    const realRoot = tryRealpath(absRoot) ?? absRoot;
    const { fileNodes, symbolsByPath, diskTruncatedFiles } = collectGrepCandidateFiles(
        graph,
        repoRoot,
        absRoot,
        realRoot,
        cfg,
        opts.skipGeneratedAndFixtures,
    );

    const stamp = graphCacheStamp(graph);
    const textCache = getOrInitGraphMapCache(
        graph,
        "_grepFileTextCache",
        "_grepFileTextStamp",
        `${absRoot}\0${realRoot}\0${stamp}`,
    );
    const safePathCache = getOrInitGraphMapCache(
        graph,
        "_grepSafePathCache",
        "_grepSafePathStamp",
        `${absRoot}\0${realRoot}\0${stamp}`,
    );
    const needLinesByPath =
        !opts.filesWithMatches && !opts.countOnly && (cfg.baseBefore > 0 || cfg.baseAfter > 0 || opts.source);
    const states = specs.map((s) => ({
        isSimpleFixed: s.isSimpleFixed,
        isMultiline: s.isMultiline,
        pattern: s.pattern,
        regex: s.regex,
        hasDollarAnchor: !s.isSimpleFixed && s.regex.source.includes("$"),
        symbolsByPath,
        inDegree,
        maxHitsPerSymbol: cfg.maxHitsPerSymbol,
        maxCount: cfg.maxCount,
        groups: new Map(),
        fileHits: new Map(),
        totalMatchedLines: 0,
        linesByPath: needLinesByPath ? new Map() : null,
    }));

    const verifiedDirs = new Map();
    let truncatedFiles = diskTruncatedFiles;
    for (const file of fileNodes) {
        const resolved = resolveGrepSafePath(
            file.path,
            absRoot,
            realRoot,
            safePathCache,
            textCache,
            cfg.maxFileBytes,
            verifiedDirs,
        );
        if (resolved.status !== "ok") {
            if (resolved.status === "unreadable") truncatedFiles++;
            continue;
        }
        const text = readCachedGrepFileText(file.path, resolved.safe, textCache, cfg.maxTextCacheBytes);
        if (text === null) {
            truncatedFiles++;
            continue;
        }
        scanGrepFileAgainstStates(file, text, states);
    }

    const skipIgnoredScan = Boolean(
        opts.skipIgnoredScan ||
            (specs.length >= 2 && !opts.includeIgnoredDirsOnMultiHit && states.some((s) => s.totalMatchedLines > 0)),
    );
    const scopeLabel = cfg.inPrefix ? (Array.isArray(cfg.inPrefix) ? cfg.inPrefix.join(",") : cfg.inPrefix) : undefined;
    const finCtx = {
        repoRoot,
        truncatedFiles,
        maxHits: cfg.maxHits,
        explicitContext: cfg.explicitContext,
        baseBefore: cfg.baseBefore,
        baseAfter: cfg.baseAfter,
        sourceOpt: opts.source,
        skipIgnoredScan,
    };
    return specs.map((spec, idx) => {
        const res = finalizeSingleGrepResult(spec, states[idx], fileNodes, finCtx);
        return scopeLabel ? { ...res, scope: scopeLabel } : res;
    });
}

export const grepGraph = (graph, repoRoot, pattern, opts = {}) => grepGraphMany(graph, repoRoot, [pattern], opts)[0];
