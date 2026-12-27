import { resolve } from "node:path";
import { resolveFastQueryMode } from "../context/graph-store.js";
import { contextDirFor, isTestPath, pathUnderPrefix } from "../util/paths.js";
import {
    queryCodeFileEntriesSqlite,
    queryFileNodesSqlite,
    queryGraphMetaSqlite,
    queryInDegreeSqlite,
    queryIndexedFilesSqlite,
} from "../storage/sqlite-query.js";
import { escapeRegExp, fmtLine, isSpanCovered, plural, spanRange } from "../util/spans.js";
import { readAgySession as readSessionState } from "../util/session.js";
import { grepGraphMany, normalizeBreAlternation } from "./grep.js";
import { compileSafeUserRegex } from "./user-regexp.js";

const DOTTED_FILE_OR_IMPORT_RE =
    /(?:^|[\s/'"`\\])[\w.-]+\\?\.(?:[cm]?[jt]sx?|pyi?|luau?|go|rs|java|kt|swift|rb|php|cs|dart|gd|ex|exs|erl|sql|sh|md|json|ya?ml|toml|html?|css|scss|vue|svelte|astro|c|cc|cpp|h|hpp|proto|prisma|graphql|gql|txt|cfg|ini|xml)(?:$|[\s'"`\\)])/i;
const UNSAFE_REGEX_ERROR_RE = /catastrophic backtracking|exceeds max(?:imum)? length/i;
const DEFAULT_MAX_GREP_FILE_BYTES = 512 * 1024;
const clipText = (s) => (s.length > 140 ? `${s.slice(0, 137)}…` : s);
const toOptNum = (raw) => (raw !== undefined ? Number(raw) : undefined);

function groupHeader(g) {
    const edgeSuffix = g.inDegree > 0 ? ` · used by ${g.inDegree}` : "";
    return g.symbol
        ? `${g.symbol.name} · ${g.symbol.kind} · ${g.symbol.path}:${g.symbol.span}${edgeSuffix}`
        : `${g.path} (module level)${edgeSuffix}`;
}

function isGroupSymbolSeen(g, seenSpans) {
    if (!seenSpans || !g?.symbol?.path || !g.symbol.span) return false;
    const sr = spanRange(g.symbol.span);
    return Boolean(sr && sr.end - sr.start + 1 >= 15 && isSpanCovered(seenSpans, g.symbol.path, sr.start, sr.end, 1));
}

function formatGroup(g, allowContext = true, contextTrimmed = false) {
    const lines = [groupHeader(g)];
    if (allowContext && g.contextBlocks?.length > 0) {
        g.contextBlocks.forEach((block, idx) => {
            if (idx > 0) lines.push("  …");
            for (const row of block.lines) lines.push(`  ${fmtLine(row.line, clipText(row.text))}`);
        });
    } else {
        for (const h of g.hits) lines.push(`  ${fmtLine(h.line, clipText(h.text))}`);
        if (contextTrimmed) lines.push("  [context trimmed]");
    }
    if (g.omittedHits > 0) lines.push(`  … (+${g.omittedHits} more in this symbol)`);
    return lines.join("\n");
}

function formatGrepHeader(result) {
    const filesHit =
        Array.isArray(result.files) && result.files.length > 0
            ? result.files.length
            : new Set(result.groups.map((g) => g.path)).size;
    return `"${result.pattern}" — ${result.totalHits} hits in ${result.groups.length} symbols across ${filesHit} files (searched ${result.filesSearched} indexed files)${result.regexFallbackNote ? `  ${result.regexFallbackNote}` : ""}`;
}

function roundRobinSubdirBuckets(groups) {
    if (groups.length <= 2) return groups;
    const buckets = new Map();
    for (const g of groups) {
        const segs = String(g.path || "")
            .replace(/\\/g, "/")
            .replace(/^\.\//, "")
            .split("/")
            .filter(Boolean);
        const key = segs.length >= 3 ? `${segs[0]}/${segs[1]}` : segs.length === 2 ? segs[0] : ".";
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(g);
    }
    if (buckets.size <= 1) return groups;
    const queues = [...buckets.values()];
    const out = [];
    for (let depth = 0; out.length < groups.length; depth++) {
        let progressed = false;
        for (const q of queues)
            if (depth < q.length) {
                out.push(q[depth]);
                progressed = true;
            }
        if (!progressed) break;
    }
    return out;
}

function formatFileListOrCount(result, opts) {
    const maxBytes = opts.maxBytes ?? 2500;
    const maxLines = Number.isInteger(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : 60;
    const entries =
        Array.isArray(result.files) && result.files.length > 0
            ? result.files
            : [
                  ...new Map(
                      result.groups.map((g) => [
                          g.path,
                          { path: g.path, hits: g.hits.length + (g.omittedHits ?? 0), inDegree: g.inDegree },
                      ]),
                  ).values(),
              ];
    const head = formatGrepHeader(result);
    const lines = [head, ""];
    let bytes = Buffer.byteLength(head, "utf8") + 2,
        shown = 0;
    for (const f of entries) {
        if (shown >= maxLines) break;
        const row = opts.filesWithMatches ? f.path : `${f.path}: ${f.hits}`;
        const rb = Buffer.byteLength(row, "utf8") + 1;
        if (shown > 0 && bytes + rb > maxBytes) break;
        lines.push(row);
        bytes += rb;
        shown++;
    }
    if (entries.length > shown) lines.push(`… (+${entries.length - shown} more files — narrow with --in <path>)`);
    return `${lines.join("\n")}\n`;
}

export function formatGrepResult(result, opts = {}) {
    if (opts.filesWithMatches || opts.countOnly) return formatFileListOrCount(result, opts);
    const explicitCtx = Boolean(opts.explicitContext);
    const totalHits = result.totalHits ?? result.hits ?? 0;
    const wideCtx = Boolean(
        explicitCtx && ((opts.context ?? 0) > 4 || (opts.beforeContext ?? 0) > 4 || (opts.afterContext ?? 0) > 4),
    );
    const maxBytes = opts.maxBytes ?? (wideCtx ? 5600 : explicitCtx ? 4800 : 3000);
    const contextCapBytes =
        opts.contextCapBytes ?? Math.min(wideCtx ? 4400 : explicitCtx ? 3600 : 2100, Math.floor(maxBytes * 0.78));
    const hasContext = result.groups.some((g) => g.contextBlocks?.length > 0);
    const maxContextGroups = explicitCtx ? 10 : totalHits > 16 ? 0 : totalHits > 8 || result.groups.length > 5 ? 3 : 10;
    const maxGroups = !hasContext || maxContextGroups === 0 ? 20 : 12;
    const maxLines = Number.isInteger(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : Infinity;
    const seenSpans = !explicitCtx ? opts.seenSpans : null;

    const { files: tFiles, hits: tHits } = result.truncated;
    const truncParts = [];
    if (tHits > 0) truncParts.push(`${plural(tHits, "more hit")} beyond the cap`);
    if (tFiles > 0) truncParts.push(`${plural(tFiles, "indexed file")} unreadable`);
    const head =
        truncParts.length > 0
            ? `${formatGrepHeader(result)}\n(truncated: ${truncParts.join(", ")} — narrow with --in or refine the pattern)`
            : formatGrepHeader(result);

    const prod = [],
        tests = [];
    for (const g of result.groups) (isTestPath(g.path) ? tests : prod).push(g);
    const shown = [...roundRobinSubdirBuckets(prod), ...roundRobinSubdirBuckets(tests)].slice(0, maxGroups);

    const blocks = [head, ""];
    let totalBytes = Buffer.byteLength(head, "utf8"),
        emittedLines = 0,
        linesClipped = false,
        anyContextTrimmed = false;
    for (let idx = 0; idx < shown.length; idx++) {
        const g = shown[idx];
        const hasCtxBlocks = Boolean(g.contextBlocks?.length > 0);
        const allowContext = idx < maxContextGroups && totalBytes < contextCapBytes && !isGroupSymbolSeen(g, seenSpans);
        const ctxTrimmed = Boolean(opts.explicitContext && hasCtxBlocks && !allowContext);
        if (ctxTrimmed) anyContextTrimmed = true;
        let text = formatGroup(g, allowContext, ctxTrimmed);
        if (Number.isFinite(maxLines)) {
            const rem = Math.max(0, maxLines - emittedLines);
            if (rem === 0) break;
            const split = text.split("\n");
            if (split.length > rem) {
                if (idx > 0 && rem < 2) break;
                text = split.slice(0, Math.max(2, rem)).join("\n");
                emittedLines = maxLines;
                linesClipped = true;
                if (opts.explicitContext && hasCtxBlocks) anyContextTrimmed = true;
            } else {
                emittedLines += split.length;
            }
        }
        const block = `${text}\n`;
        const fb = Buffer.byteLength(block, "utf8");
        if (idx > 0 && totalBytes + fb > maxBytes) {
            if (opts.explicitContext && hasCtxBlocks) anyContextTrimmed = true;
            break;
        }
        totalBytes += fb;
        blocks.push(block);
        if (opts.shownGroups && allowContext && hasCtxBlocks && !linesClipped) {
            const contextBlocks = g.contextBlocks.filter((cb) =>
                cb.lines.every((row) => clipText(row.text) === row.text),
            );
            opts.shownGroups.push({ path: g.path, contextBlocks });
        }
        if (totalBytes >= maxBytes || emittedLines >= maxLines) {
            if (opts.explicitContext && idx + 1 < shown.length) anyContextTrimmed = true;
            break;
        }
    }
    const rendered = blocks.length - 2;
    const ctxTag = anyContextTrimmed ? " [context trimmed]" : "";
    if (result.groups.length > rendered)
        blocks.push(`… (+${result.groups.length - rendered} more symbols${ctxTag} — narrow with --in <path>)\n`);
    else if (linesClipped) blocks.push(`… (truncated at --max-lines ${maxLines}${ctxTag})\n`);
    else if (anyContextTrimmed) blocks.push("… [context trimmed — narrow with --in or --max-count]\n");
    return blocks.join("\n").replace(/\n+$/, "\n");
}

export function zeroHitNote(result, opts = {}) {
    const scope = result.scope ?? result.in ?? opts.in;
    const pattern = String(result.pattern ?? "");
    const base = scope
        ? `no hits for "${pattern}" in ${result.filesSearched} indexed files under ${Array.isArray(scope) ? scope.join(", ") : String(scope)} — widen or omit --in`
        : DOTTED_FILE_OR_IMPORT_RE.test(pattern)
          ? `no hits for "${pattern}" in ${result.filesSearched} indexed files (use raw grep only for unindexed docs/configs)`
          : `no hits for "${pattern}" in ${result.filesSearched} indexed files — retry with a bare symbol/substring (or raw grep only for unindexed docs/configs)`;
    const notes = [];
    if ((result.truncated?.files ?? 0) > 0) notes.push(`${plural(result.truncated.files, "indexed file")} unreadable`);
    if (result.ignoredDirs?.length > 0) notes.push(`git-ignored matches in ${result.ignoredDirs.join(", ")}`);
    return notes.length === 0 ? base : `${base} (${notes.join("; ")})`;
}

const isSafeRegexFallbackError = (err) => err instanceof SyntaxError && !UNSAFE_REGEX_ERROR_RE.test(err.message || "");

export function runGrepWithRegexFallback(grepFn, pattern, opts) {
    try {
        return grepFn(pattern, opts);
    } catch (err) {
        if (opts.fixed || !isSafeRegexFallbackError(err)) throw err;
        const lit = String(pattern).replace(/\\([().+?^${}[\]|])/g, "$1");
        const res = grepFn(lit, { ...opts, fixed: true });
        if (res && typeof res === "object")
            (res.result && typeof res.result === "object" ? res.result : res).regexFallbackNote =
                `(invalid regex; matched literal "${lit}")`;
        return res;
    }
}

function prepareCompiledPatternSpec(pattern, opts) {
    const raw = String(pattern ?? "");
    const fixed = Boolean(opts.fixed);
    const ignoreCase = Boolean(opts.ignoreCase);
    const wordRegexp = Boolean(opts.wordRegexp);
    const base = { pattern: raw, fixed, ignoreCase, wordRegexp };
    if (fixed) return base;
    const normalized = normalizeBreAlternation(raw);
    const compiledSrc = wordRegexp ? `(?<![A-Za-z0-9_])(?:${normalized})(?![A-Za-z0-9_])` : normalized;
    try {
        const regex = compileSafeUserRegex(compiledSrc, ignoreCase ? "im" : "m");
        return { ...base, pattern: normalized, regex };
    } catch (err) {
        if (!isSafeRegexFallbackError(err)) throw err;
        const lit = raw.replace(/\\([().+?^${}[\]|])/g, "$1");
        const litBase = escapeRegExp(lit);
        const litRegex = wordRegexp
            ? new RegExp(`(?<![A-Za-z0-9_])(?:${litBase})(?![A-Za-z0-9_])`, ignoreCase ? "im" : "m")
            : undefined;
        return {
            ...base,
            pattern: lit,
            fixed: true,
            ...(litRegex ? { regex: litRegex } : {}),
            regexFallbackNote: `(invalid regex; matched literal "${lit}")`,
        };
    }
}

function dedupeCrossPatternGroups(hitResults) {
    if (hitResults.length < 2) return hitResults;
    const seen = new Set();
    return hitResults.map((res, idx) => {
        if (idx === 0) {
            for (const g of res.groups) {
                const k = g.symbol?.id ?? `file:${g.path}`;
                if (g.contextBlocks?.length) for (const b of g.contextBlocks) seen.add(`${k}:${b.start}-${b.end}`);
                else if (g.hits.length) seen.add(`${k}:${g.hits[0].line}-${g.hits[g.hits.length - 1].line}`);
            }
            return res;
        }
        const filtered = res.groups
            .map((g) => {
                const k = g.symbol?.id ?? `file:${g.path}`;
                if (g.contextBlocks?.length) {
                    const blocks = g.contextBlocks.filter((b) => {
                        const key = `${k}:${b.start}-${b.end}`;
                        if (seen.has(key)) return false;
                        seen.add(key);
                        return true;
                    });
                    return blocks.length > 0 ? { ...g, contextBlocks: blocks } : null;
                }
                if (!g.hits.length) return null;
                const key = `${k}:${g.hits[0].line}-${g.hits[g.hits.length - 1].line}`;
                if (seen.has(key)) return null;
                seen.add(key);
                return g;
            })
            .filter(Boolean);
        return filtered.length === res.groups.length ? res : { ...res, groups: filtered };
    });
}

class LazySqliteInDegreeMap extends Map {
    constructor(outDir) {
        super();
        this._outDir = outDir;
    }
    get(id) {
        if (super.has(id)) return super.get(id);
        const d = queryInDegreeSqlite(this._outDir, id);
        super.set(id, d);
        return d;
    }
}

function createSqliteGrepAdapter(outDir) {
    const allPaths = queryIndexedFilesSqlite(outDir);
    const codeFiles = queryCodeFileEntriesSqlite(outDir);
    const meta = queryGraphMetaSqlite(outDir);
    const symCache = new Map();
    const symbolsByPath = {
        get(filePath) {
            if (symCache.has(filePath)) return symCache.get(filePath);
            const nodes = queryFileNodesSqlite(outDir, filePath);
            const syms = [];
            for (const n of nodes) {
                if (n.kind === "file") continue;
                const b = spanRange(n.span);
                if (b) syms.push({ node: n, start: b.start, end: b.end });
            }
            syms.sort((a, b) => a.start - b.start || a.end - a.start - (b.end - b.start));
            symCache.set(filePath, syms);
            return syms;
        },
    };
    const inDegree = new LazySqliteInDegreeMap(outDir);
    return {
        meta: meta ?? {},
        nodes: allPaths.map((p) => ({ id: p, kind: "file", path: p })),
        edges: [],
        _inDegree: inDegree,
        _inDegreeEdgeLen: 0,
        _fileCount: codeFiles.length,
        _getGrepSymbolIndex(inPrefix) {
            const fileNodes =
                inPrefix === undefined ? codeFiles : codeFiles.filter((f) => pathUnderPrefix(f.path, inPrefix));
            return { fileNodes, symbolsByPath };
        },
    };
}

function makeCliError(message, exitCode = 1) {
    const err = new Error(message);
    err.exitCode = exitCode;
    return err;
}

export function runGrepCommand(patternInput, dir, opts = {}) {
    const root = resolve(dir);
    const contextDir = contextDirFor(root, opts.globalDir);
    const fast = resolveFastQueryMode(contextDir, opts);
    let graph;
    let fileCount;
    if (fast.mode === "sqlite") {
        graph = createSqliteGrepAdapter(fast.outDir);
        fileCount = graph._fileCount;
    } else {
        graph = fast.graph;
        if (!graph) throw makeCliError("✗ no graph — run plexer build first", 1);
        fileCount =
            graph._grepSymbolIndex && graph._grepNodeStamp
                ? graph._grepSymbolIndex.fileNodes.length
                : graph.nodes.filter((n) => n.kind === "file").length;
    }
    const patterns = (Array.isArray(patternInput) ? patternInput : [patternInput]).filter(
        (p) => typeof p === "string" && p.length > 0,
    );
    if (patterns.length === 0) throw makeCliError("✗ grep pattern cannot be empty", 1);
    let results;
    try {
        results = grepGraphMany(
            graph,
            root,
            patterns.map((p) => prepareCompiledPatternSpec(p, opts)),
            {
                ignoreCase: opts.ignoreCase,
                fixed: opts.fixed,
                wordRegexp: opts.wordRegexp,
                in: opts.in,
                ext: opts.ext,
                context: toOptNum(opts.context),
                beforeContext: toOptNum(opts.beforeContext),
                afterContext: toOptNum(opts.afterContext),
                maxCount: toOptNum(opts.maxCount),
                filesWithMatches: Boolean(opts.filesWithMatches),
                countOnly: Boolean(opts.countOnly),
                source: opts.source,
                skipIgnoredScan: Boolean(opts.skipIgnoredScan) || fileCount > 250,
                includeIgnoredDirsOnMultiHit: Boolean(opts.json),
                skipGeneratedAndFixtures: !opts.includeFixtures,
                maxFileBytes: Number(opts.maxFileBytes) > 0 ? Number(opts.maxFileBytes) : DEFAULT_MAX_GREP_FILE_BYTES,
            },
        );
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw makeCliError(
            err instanceof SyntaxError ? `✗ invalid pattern "${patterns[0] ?? ""}": ${msg}` : `✗ ${msg}`,
            1,
        );
    }
    if (opts.json) {
        console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
        return;
    }
    const hitResults = results.filter((r) => r.totalHits > 0);
    const missResults = results.filter((r) => r.totalHits === 0);
    if (missResults.length > 0) {
        if (patterns.length >= 2 && hitResults.length > 0)
            console.error(
                `no hits in ${missResults[0].filesSearched} indexed files for: ${missResults.map((r) => `"${r.pattern}"`).join(", ")}`,
            );
        else for (const r of missResults) console.error(zeroHitNote(r));
    }
    if (hitResults.length === 0) return;

    const legacySeen = !opts.explicitContext && opts.sessionId ? readSessionState(opts.sessionId)?.seenSpans : null;
    const seenSpans =
        !opts.explicitContext && (opts.seenSpans || legacySeen)
            ? { ...(legacySeen ?? {}), ...(opts.seenSpans ?? {}) }
            : null;
    const deduped =
        opts.filesWithMatches || opts.countOnly
            ? hitResults
            : dedupeCrossPatternGroups(hitResults).filter((r) => r.groups.length > 0);
    const wideCtx = Boolean(
        opts.explicitContext &&
            ((Number(opts.context) || 0) > 4 ||
                (Number(opts.beforeContext) || 0) > 4 ||
                (Number(opts.afterContext) || 0) > 4),
    );
    const singleBudget = wideCtx ? 5600 : opts.explicitContext ? 4800 : 3000;
    const perBudget = deduped.length >= 2 ? Math.max(850, Math.floor(7200 / deduped.length)) : singleBudget;
    const outBlocks = deduped.map((r) =>
        formatGrepResult(r, {
            maxBytes: perBudget,
            explicitContext: Boolean(opts.explicitContext),
            context: toOptNum(opts.context),
            beforeContext: toOptNum(opts.beforeContext),
            afterContext: toOptNum(opts.afterContext),
            filesWithMatches: Boolean(opts.filesWithMatches),
            countOnly: Boolean(opts.countOnly),
            maxLines: toOptNum(opts.maxLines),
            seenSpans,
        }).trimEnd(),
    );
    if (outBlocks.length > 0) process.stdout.write(`${outBlocks.join("\n\n")}\n`);
}
