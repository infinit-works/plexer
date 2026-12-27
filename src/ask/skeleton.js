/** The signatures of a file: `plexer read --skeleton`. */
import { isAbsolute, resolve } from "node:path";
import { resolveFastQueryMode } from "../context/graph-store.js";
import { contextDirFor } from "../context/node-file.js";
import { queryFileNodesSqlite, queryIndexedFilesSqlite } from "../storage/sqlite-query.js";
import { isTestPath, resolveModuleIndexPath } from "../util/paths.js";
import { plural, spanStart } from "../util/spans.js";
import { graphCacheMatches, graphCacheStamp, setHiddenProps } from "./graph-cache.js";
import { suggestClosestFiles } from "./text-helpers.js";

const stripExt = (p) => String(p ?? "").replace(/\.[a-z0-9]+$/i, "");
const sortBySpan = (a, b) =>
    spanStart(a.span, 0) - spanStart(b.span, 0) ||
    String(a.name ?? "").localeCompare(String(b.name ?? "")) ||
    String(a.id ?? "").localeCompare(String(b.id ?? ""));
const toEntry = (n) => ({
    file: n.path,
    name: n.name,
    kind: n.kind,
    span: n.span,
    exported: Boolean(n.exported),
    signature: n.signature,
    summary: n.summary?.split("\n")[0].trim() || undefined,
});

function ensureByPathIndex(graph) {
    if (graphCacheMatches(graph._skeletonStamp, graph) && graph._skeletonByPath) return graph._skeletonByPath;
    const byPath = new Map();
    for (const n of graph.nodes) {
        if (!n.path) continue;
        let list = byPath.get(n.path);
        if (!list) byPath.set(n.path, (list = []));
        if (n.kind !== "file") list.push(n);
    }
    for (const list of byPath.values()) list.sort(sortBySpan);
    setHiddenProps(graph, { _skeletonByPath: byPath, _skeletonStamp: graphCacheStamp(graph) });
    return byPath;
}

const singleResult = (p, getDefs) => {
    const defs = getDefs(p) ?? [];
    return defs.length
        ? { file: p, entries: defs.map(toEntry) }
        : { file: p, entries: [], note: "no definitions indexed for this file" };
};

const listFiles = (files, getDefs) => ({ files, entries: files.flatMap((path) => (getDefs(path) ?? []).map(toEntry)) });

function ambiguousPath(file, paths, question = "matches") {
    const list = [...paths].sort().join(", ");
    return {
        file,
        entries: [],
        note: `ambiguous — matches: ${list}`,
        error: `ambiguous path "${file}" — ${question}: ${list}${question === "matches" ? "" : "?"}`,
    };
}

function resolveDirPrefix(file, normFile, getDefs, allPaths) {
    const normDir = normFile.replace(/^\.?\/+/, "").replace(/\/+$/, "");
    if (!normDir) return null;
    const prefix = `${normDir}/`;
    let dirPaths = allPaths.filter((p) => p.startsWith(prefix));
    if (!dirPaths.length) dirPaths = allPaths.filter((p) => p.toLowerCase().startsWith(prefix.toLowerCase()));
    if (!dirPaths.length) return null;
    const nonTest = dirPaths.filter((p) => !isTestPath(p));
    const eligible = nonTest.length ? nonTest : dirPaths;
    const res = listFiles(eligible.slice(0, 12).sort(), getDefs);
    if (eligible.length > 12) {
        res.omittedFiles = eligible.length - 12;
        res.note = `showing 12 of ${eligible.length} files (${res.omittedFiles} omitted — narrow directory path)`;
    }
    return res;
}

function resolveStemFallback(file, normFile, getDefs, allPaths) {
    let dirResult;
    const tryDir = () =>
        dirResult !== undefined ? dirResult : (dirResult = resolveDirPrefix(file, normFile, getDefs, allPaths));
    if ((String(file ?? "").endsWith("/") || normFile.endsWith("/")) && tryDir()) return dirResult;
    const normStem = stripExt(normFile.replace(/^\.?\/+/, "").replace(/\/+$/, ""));
    if (normStem) {
        const exactStem = allPaths.filter((p) => stripExt(p).toLowerCase() === normStem.toLowerCase());
        if (exactStem.length === 1) return singleResult(exactStem[0], getDefs);
        if (tryDir()) return dirResult;
        const matchStem = (ci) =>
            allPaths.filter((p) => {
                const t = ci ? normStem.toLowerCase() : normStem,
                    c = ci ? stripExt(p).toLowerCase() : stripExt(p);
                return c === t || c.endsWith(`/${t}`);
            });
        let stemPaths = matchStem(false);
        if (!stemPaths.length) stemPaths = matchStem(true);
        if (stemPaths.length === 1) return singleResult(stemPaths[0], getDefs);
        if (stemPaths.length > 1) return ambiguousPath(file, stemPaths, "did you mean");
    }
    if (tryDir()) return dirResult;
    const suggestions = suggestClosestFiles(normFile || file, allPaths, 3);
    if (suggestions.length) {
        const hint = `did you mean: ${suggestions.join(", ")}?`;
        return {
            file,
            entries: [],
            note: `no definitions indexed for "${file}" — ${hint}`,
            error: `no file "${file}" in the graph — ${hint}`,
        };
    }
    return { file, entries: [], note: "no definitions indexed for this file" };
}

function findMatchingPaths(allPaths, file, normFile, ci) {
    const exact = [],
        suffix = [];
    const lNorm = ci ? normFile.toLowerCase() : normFile,
        lSuf = `/${lNorm}`;
    for (const p of allPaths) {
        const cmp = ci ? p.toLowerCase() : p;
        if (cmp === lNorm || (!ci && p === file)) {
            exact.push(p);
            suffix.push(p);
        } else if (cmp.endsWith(lSuf)) {
            suffix.push(p);
        }
    }
    return exact.length ? exact : suffix;
}

function skeletonFromSqlite(outDir, file, normFile) {
    const rawExact = file && file !== normFile ? queryFileNodesSqlite(outDir, file) : [];
    const exactNodes = rawExact.length ? rawExact : normFile ? queryFileNodesSqlite(outDir, normFile) : [];
    if (exactNodes.length > 0) {
        const defs = exactNodes.filter((n) => n.kind !== "file").sort(sortBySpan);
        return defs.length
            ? { file: defs[0].path, entries: defs.map(toEntry) }
            : { file: normFile, entries: [], note: "no definitions indexed for this file" };
    }
    const allPaths = queryIndexedFilesSqlite(outDir);
    const allPathSet = new Set(allPaths);
    const getDefs = (p) =>
        queryFileNodesSqlite(outDir, p)
            .filter((n) => n.kind !== "file")
            .sort(sortBySpan);
    const modIdx = resolveModuleIndexPath(normFile, (cand) => allPathSet.has(cand));
    if (modIdx) return singleResult(modIdx, getDefs);
    let chosen = findMatchingPaths(allPaths, file, normFile, false);
    if (!chosen.length) chosen = findMatchingPaths(allPaths, file, normFile, true);
    if (chosen.length > 1) return ambiguousPath(file, chosen);
    if (chosen.length === 1) return singleResult(chosen[0], getDefs);
    return resolveStemFallback(file, normFile, getDefs, allPaths);
}

export function skeleton(dir, file, opts = {}) {
    const absDir = resolve(dir);
    const rawStr = String(file ?? "").replace(/\\/g, "/");
    const rootSlash = `${absDir.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
    const caseInsensitiveFs = process.platform === "win32" || process.platform === "darwin";
    let normFile;
    if (
        rawStr.startsWith(rootSlash) ||
        (caseInsensitiveFs && rawStr.toLowerCase().startsWith(rootSlash.toLowerCase()))
    ) {
        normFile = rawStr.slice(rootSlash.length);
    } else if (isAbsolute(rawStr) || /^[A-Za-z]:\//.test(rawStr)) {
        return {
            file,
            entries: [],
            error: `path outside repository root: "${file}"`,
            note: `path outside repository root: "${file}"`,
        };
    } else {
        normFile = rawStr.replace(/^\.\//, "");
    }
    const fast = resolveFastQueryMode(contextDirFor(absDir, opts.contextDir), opts);
    if (fast.mode === "sqlite") return skeletonFromSqlite(fast.outDir, file, normFile);
    const graph = fast.graph;
    if (!graph) return { file, entries: [], note: "no wiring graph — run `plexer build` first" };
    const byPath = ensureByPathIndex(graph);
    const exactMatch = byPath.get(file) ?? byPath.get(normFile);
    if (exactMatch)
        return exactMatch.length
            ? { file: exactMatch[0].path, entries: exactMatch.map(toEntry) }
            : { file: normFile, entries: [], note: "no definitions indexed for this file" };
    const allPaths = [...byPath.keys()].sort();
    const getDefs = (p) => byPath.get(p) ?? [];
    const modIdx = resolveModuleIndexPath(normFile, (cand) => byPath.has(cand));
    if (modIdx) return singleResult(modIdx, getDefs);
    let chosen = findMatchingPaths(allPaths, file, normFile, false);
    if (!chosen.length) chosen = findMatchingPaths(allPaths, file, normFile, true);
    if (chosen.length > 1) return ambiguousPath(file, chosen);
    if (chosen.length === 1) return singleResult(chosen[0], getDefs);
    return resolveStemFallback(file, normFile, getDefs, allPaths);
}

function sigContainsName(sig, name) {
    if (!sig || !name || name.includes("#")) return false;
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^A-Za-z0-9_$])${esc}(?:$|[^A-Za-z0-9_$])`).test(sig);
}

function renderEntryLines(entries, compact) {
    const [maxSig, maxSum, expOnly] = compact ? [72, 0, true] : entries.length > 30 ? [90, 60, true] : [110, 90, false];
    return entries.map((e) => {
        const sum =
            maxSum > 0 && e.summary && (!expOnly || e.exported)
                ? ` — ${e.summary.length > maxSum ? `${e.summary.slice(0, maxSum - 1)}…` : e.summary}`
                : "";
        const sig = e.signature
            ? e.signature.length > maxSig
                ? `${e.signature.slice(0, maxSig - 1)}…`
                : e.signature
            : "";
        const exp = e.exported && !/^(?:export|pub)\b/.test(sig) ? "export " : "";
        if (sigContainsName(sig, e.name)) {
            const selfDesc =
                /^(?:export\s+|local\s+|async\s+|pub\s+)*(?:function|type|class|interface|enum|struct|def|fn)\b/.test(
                    sig,
                );
            return `- ${e.span}  ${exp}${selfDesc ? "" : `[${e.kind}] `}${sig}${sum}`;
        }
        return `- ${e.span}  ${exp}${e.kind} ${e.name}${sig ? `  ${sig}` : ""}${sum}`;
    });
}

function fitLinesWithinBytes(lines, startBytes, maxBytes, requireOne) {
    const kept = [];
    let bytes = startBytes;
    for (const ln of lines) {
        const lb = Buffer.byteLength(ln, "utf8") + 1;
        if ((!requireOne || kept.length > 0) && bytes + lb > maxBytes) break;
        kept.push(ln);
        bytes += lb;
    }
    return { kept, bytes };
}

const titleOf = (file, entries) => `# ${file}: ${plural(entries.length, "signature")}`;

export function formatSkeleton(r, opts = {}) {
    if (Array.isArray(r.files)) {
        const byFile = new Map();
        for (const e of r.entries ?? []) {
            let arr = byFile.get(e.file);
            if (!arr) byFile.set(e.file, (arr = []));
            arr.push(e);
        }
        const buildMulti = (compact) => {
            const sections = r.files.map((file) => {
                const list = byFile.get(file) ?? [];
                return { secHead: titleOf(file, list), lines: renderEntryLines(list, compact) };
            });
            return {
                sections,
                text: `${sections.map((s) => [s.secHead, ...s.lines].join("\n")).join("\n\n")}${r.omittedFiles > 0 ? `\n\n… (${r.note})` : ""}\n`,
            };
        };
        let rendered = buildMulti(Boolean(opts.compact));
        if (Buffer.byteLength(rendered.text, "utf8") > 6000 && !opts.compact) rendered = buildMulti(true);
        if (Buffer.byteLength(rendered.text, "utf8") <= 8800) return rendered.text;
        const keptSections = [];
        let bytes = 0,
            droppedFiles = r.omittedFiles ?? 0,
            droppedSyms = 0;
        for (let si = 0; si < rendered.sections.length; si++) {
            const sec = rendered.sections[si];
            const headBytes = (keptSections.length ? 2 : 0) + Buffer.byteLength(`${sec.secHead}\n`, "utf8");
            if (keptSections.length && bytes + headBytes > 8550) {
                droppedFiles += rendered.sections.length - si;
                break;
            }
            const fit = fitLinesWithinBytes(sec.lines, bytes + headBytes, 8550, keptSections.length === 0);
            keptSections.push([sec.secHead, ...fit.kept].join("\n"));
            bytes = fit.bytes;
            if (fit.kept.length < sec.lines.length) {
                droppedSyms += sec.lines.length - fit.kept.length;
                droppedFiles += rendered.sections.length - si - 1;
                break;
            }
        }
        const notices = [
            droppedSyms > 0 && `+${droppedSyms} more symbols`,
            droppedFiles > 0 && `+${droppedFiles} more files`,
        ].filter(Boolean);
        return `${keptSections.join("\n\n")}${notices.length ? `\n\n… (truncated: ${notices.join(", ")} — narrow path or run \`plexer read --skeleton <file>\`)` : ""}\n`;
    }
    const head = titleOf(r.file, r.entries ?? []);
    if (!r.entries?.length) return `${head}\n\n${r.note ?? r.error ?? "no definitions."}\n`;
    if (opts.summaryOnly) {
        const preview = r.entries
            .slice(0, 8)
            .map((e) => `${e.name}(${e.span})`)
            .join(", ");
        return `${head} (${preview}${r.entries.length > 8 ? `, +${r.entries.length - 8} more` : ""} — run \`plexer read --skeleton ${r.file}\` for full signatures)\n`;
    }
    let lines = renderEntryLines(r.entries, Boolean(opts.compact));
    let out = `${head}\n${lines.join("\n")}\n`;
    if (Buffer.byteLength(out, "utf8") > 6000 && !opts.compact) {
        lines = renderEntryLines(r.entries, true);
        out = `${head}\n${lines.join("\n")}\n`;
    }
    if (Buffer.byteLength(out, "utf8") <= 8800) return out;
    const { kept } = fitLinesWithinBytes(lines, Buffer.byteLength(`${head}\n`, "utf8"), 8650, true);
    if (lines.length > kept.length)
        kept.push(`- … (+${lines.length - kept.length} more symbols — run \`plexer read ${r.file}:Lx-Ly\`)`);
    return `${head}\n${kept.join("\n")}\n`;
}
