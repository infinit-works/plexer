/** Markdown documentation discovery, section parsing, and digest helpers for `src/ask/*`. */
import { existsSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { tryLstatSync, tryRealpath, walkDir } from "../util/fs.js";
import { contentHash, searchBody } from "../util/id.js";
import { isNestedFixtureSubprojectPath, relPosix } from "../util/paths.js";
import { readUtf8Cached } from "../util/read-cache.js";
import {
    MAX_SOURCE_READ_BYTES, fileVersion, isOutsideRelativePath, isSensitiveOrDotPath, resolveSafeRepoFile,
} from "../util/spans.js";
import { setHiddenProps } from "./ask-cache.js";

const MARKDOWN_EXT_RE = /\.mdx?$/i;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})/;
const digestDocHashes = (items) => (!items?.length ? "empty" : contentHash(items.map(([rel, hash]) => `${rel}\0${hash}`).join("\n")));
const slugHeading = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "section";

function stepMarkdownFence(trimmed, fence) {
    const m = FENCE_OPEN_RE.exec(trimmed);
    if (!m) return { fence, isFenceLine: false };
    const ch = m[1][0], len = m[1].length;
    if (!fence) return { fence: { char: ch, len }, isFenceLine: true };
    if (ch === fence.char && len >= fence.len && !trimmed.slice(len).trim()) {
        return { fence: null, isFenceLine: true };
    }
    return { fence, isFenceLine: false };
}

function safeReadUtf8(absPath, verifiedStat = null, rootCtx = null, relPath = null) {
    let targetPath = absPath;
    let st = verifiedStat;
    if (rootCtx?.absRoot && rootCtx?.realRoot) {
        const rel = relPath ?? relative(rootCtx.absRoot, resolve(absPath)).replace(/\\/g, "/");
        if (isOutsideRelativePath(rel)) return null;
        const safe = resolveSafeRepoFile(rootCtx.absRoot, rootCtx.realRoot, rel);
        if (!safe) return null;
        targetPath = safe.realFile;
        st = safe.stat;
    } else {
        const lst = tryLstatSync(absPath);
        if (!lst || lst.isSymbolicLink() || !lst.isFile()) return null;
        if (lst.size > MAX_SOURCE_READ_BYTES) return null;
        if (isSensitiveOrDotPath(relPath ?? basename(absPath))) return null;
        st ??= lst;
    }
    try { return readUtf8Cached(targetPath, st); }
    catch (err) {
        if (err && typeof err === "object" && (err.code === "ENOENT" || err.code === "EISDIR" || err.code === "EACCES" || err.code === "EPERM" || err.code === "ENOTDIR")) return null;
        throw err;
    }
}

export function collectMarkdownDocFiles(repoRoot, maxFiles = 500, opts = {}) {
    if (!repoRoot || !existsSync(repoRoot)) return [];
    const absRoot = resolve(repoRoot);
    const outRel = opts.outDir ? relPosix(absRoot, resolve(opts.outDir)).replace(/\/+$/, "") : "";
    const outInside = Boolean(outRel && outRel !== ".." && !outRel.startsWith("../") && !outRel.startsWith("..\\"));
    const markerCache = new Map();
    const found = [];
    let truncatedCount = 0;
    const consider = (relPath, absPath) => {
        if (!MARKDOWN_EXT_RE.test(relPath)) return;
        if (relPath === "plexer" || relPath.startsWith("plexer/")) return;
        if (outInside && (relPath === outRel || relPath.startsWith(`${outRel}/`))) return;
        if (isNestedFixtureSubprojectPath(relPath, absRoot, { _markerCache: markerCache })) return;
        if (found.length >= maxFiles) { truncatedCount++; return; }
        found.push({ relPath, absPath });
    };
    if (opts.repoCatalog?.byCategory?.doc) {
        for (const { relPath, absPath } of opts.repoCatalog.byCategory.doc) consider(relPath, absPath);
    } else {
        for (const absPath of opts.walked ?? walkDir(absRoot)) {
            if (!MARKDOWN_EXT_RE.test(absPath)) continue;
            consider(relPosix(absRoot, absPath), absPath);
        }
    }
    found.sort((a, b) => a.relPath.localeCompare(b.relPath));
    if (truncatedCount > 0) setHiddenProps(found, { _truncatedCount: truncatedCount });
    return found;
}

function firstMarkdownProseLine(lines) {
    let fence = null;
    for (const raw of lines) {
        const t = raw.trim();
        const next = stepMarkdownFence(t, fence);
        fence = next.fence;
        if (next.isFenceLine || fence) continue;
        if (!t || /^(---|===|\*\*\*|<!--|\[!\[|<img\b)/i.test(t) || /^#{1,6}\s+/.test(t)) continue;
        return t.replace(/^[-*+]\s+/, "").slice(0, 220);
    }
    return "";
}

const makeDocSection = (relPath, startLine, endLine, name, signature, bodyLines, bodyText) => ({
    id: `doc:${relPath}#${startLine}:${slugHeading(name)}`,
    path: relPath, kind: "doc", name,
    span: `L${startLine}-L${Math.max(startLine, endLine)}`,
    signature, summary: firstMarkdownProseLine(bodyLines) || null, exported: true, body_text: bodyText,
});

function parseMarkdownSections(relPath, content) {
    if (!content) return [];
    const lines = content.split(/\r?\n/), sections = [], stack = ["", "", ""];
    let fence = null, cur = null;
    const flush = (endLine) => {
        if (!cur) return;
        const bodyLines = lines.slice(cur.startLine, endLine);
        const bodyText = searchBody(bodyLines.join("\n"), 5000);
        if (cur.name || bodyText) sections.push(makeDocSection(relPath, cur.startLine, endLine, cur.name, cur.breadcrumb, bodyLines, bodyText));
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const next = stepMarkdownFence(line.trim(), fence);
        fence = next.fence;
        if (next.isFenceLine || fence) continue;
        const m = line.match(/^(#{1,3})\s+(.+?)\s*#*\s*$/);
        if (!m) continue;
        flush(i);
        const level = m[1].length, heading = m[2].trim();
        stack[level - 1] = heading;
        for (let k = level; k < 3; k++) stack[k] = "";
        cur = { startLine: i + 1, name: heading, breadcrumb: stack.filter(Boolean).join(" > ") || heading };
    }
    flush(lines.length);
    if (sections.length) return sections;
    const text = searchBody(content, 5000);
    if (text) sections.push(makeDocSection(relPath, 1, lines.length, basename(relPath).replace(/\.mdx?$/i, ""), relPath, lines, text));
    return sections;
}

export function loadAskMarkdownDocs(repoRoot, includeDocs, opts = {}) {
    if (includeDocs === false) return { mdNodes: [], docsDigest: "disabled" };
    const absRoot = repoRoot ? resolve(repoRoot) : null;
    const rootCtx = absRoot ? { absRoot, realRoot: tryRealpath(absRoot) ?? absRoot } : null;
    const mdNodes = [], mdHashItems = [];
    for (const { relPath, absPath } of collectMarkdownDocFiles(repoRoot, 500, { outDir: opts.outDir, repoCatalog: opts.repoCatalog, walked: opts.walked })) {
        const raw = safeReadUtf8(absPath, null, rootCtx, relPath);
        if (raw === null) continue;
        mdHashItems.push([relPath, contentHash(raw)]);
        mdNodes.push(...parseMarkdownSections(relPath, raw));
    }
    return { mdNodes, docsDigest: digestDocHashes(mdHashItems) };
}

export function resolvePreloadedMarkdownDocs(markdownDocs, explicitDigest, prevDocsHash = undefined, repoRoot = null) {
    if (typeof explicitDigest === "string" && prevDocsHash !== undefined && prevDocsHash === explicitDigest) {
        return { mdNodes: [], docsDigest: explicitDigest };
    }
    const absRoot = repoRoot ? resolve(repoRoot) : null;
    const rootCtx = absRoot ? { absRoot, realRoot: tryRealpath(absRoot) ?? absRoot } : null;
    const mdNodes = [], mdHashItems = [], rawEntries = [];
    for (const item of markdownDocs) {
        if (!item) continue;
        if (item.kind === "doc") {
            mdNodes.push(item);
            if (!explicitDigest) {
                const docKey = item.id ?? item.path ?? "";
                const docPayload = `${item.path ?? ""}\0${item.span ?? ""}\0${item.name ?? ""}\0${item.signature ?? ""}\0${item.summary ?? ""}\0${item.body_text ?? ""}`;
                mdHashItems.push([docKey, contentHash(docPayload)]);
            }
            continue;
        }
        const relPath = item.relPath ?? item.path;
        if (!relPath) continue;
        let raw = typeof item.content === "string" ? item.content : typeof item.raw === "string" ? item.raw : null;
        const hasHash = typeof item.hash === "string";
        if (raw === null && item.absPath && !(hasHash && prevDocsHash !== undefined)) {
            raw = safeReadUtf8(item.absPath, null, rootCtx, relPath);
        }
        const hash = hasHash ? item.hash : raw !== null ? contentHash(raw) : null;
        if (hash === null) continue;
        if (!explicitDigest) mdHashItems.push([relPath, hash]);
        if (raw !== null || item.absPath) rawEntries.push({ relPath, raw, absPath: hasHash ? item.absPath : null });
    }
    const docsDigest = typeof explicitDigest === "string" ? explicitDigest : digestDocHashes(mdHashItems);
    if (prevDocsHash !== undefined && docsDigest === prevDocsHash) return { mdNodes: [], docsDigest };
    for (const e of rawEntries) {
        const raw = e.raw ?? (e.absPath ? safeReadUtf8(e.absPath, null, rootCtx, e.relPath) : null);
        if (raw !== null) mdNodes.push(...parseMarkdownSections(e.relPath, raw));
    }
    return { mdNodes, docsDigest };
}

export function scanMarkdownDocNodes(root, graph, opts = {}) {
    const absRoot = root ? resolve(root) : null;
    const rootCtx = absRoot ? { absRoot, realRoot: tryRealpath(absRoot) ?? absRoot } : null;
    const files = root ? collectMarkdownDocFiles(root, 500, { outDir: opts.outDir, repoCatalog: opts.repoCatalog, walked: opts.walked }) : [];
    if (!files.length) return [];
    let stamp = "";
    for (const f of files) {
        const safe = rootCtx ? resolveSafeRepoFile(rootCtx.absRoot, rootCtx.realRoot, f.relPath) : null;
        if (!safe) continue;
        f.stat = safe.stat;
        f.safePath = safe.realFile;
        stamp += `${f.relPath}:${safe.stat.mtimeMs}:${fileVersion(safe.stat)};`;
    }
    if (graph?._mdDocCache?.stamp === stamp) return graph._mdDocCache.nodes;
    const nodes = files.flatMap((f) => {
        const content = f.stat ? safeReadUtf8(f.safePath ?? f.absPath, f.stat, rootCtx, f.relPath) : null;
        return content !== null ? parseMarkdownSections(f.relPath, content) : [];
    });
    if (graph) setHiddenProps(graph, { _mdDocCache: { stamp, nodes } });
    return nodes;
}
