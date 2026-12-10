/** Markdown documentation discovery, section parsing, and digest helpers for `src/ask/*`. */
import { existsSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { walkDir } from "../util/fs.js";
import { contentHash, searchBody } from "../util/id.js";
import { isNestedFixtureSubprojectPath, relPosix } from "../util/paths.js";
import { readUtf8Cached } from "../util/read-cache.js";
import { setHiddenProps } from "./ask-cache.js";

const MARKDOWN_EXT_RE = /\.mdx?$/i;
const digestDocHashes = (items) => (!items?.length ? "empty" : contentHash(items.map(([rel, hash]) => `${rel}\0${hash}`).join("\n")));
const slugHeading = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "section";

function safeReadUtf8(absPath) {
    try { return readUtf8Cached(absPath); }
    catch (err) {
        if (err && typeof err === "object" && (err.code === "ENOENT" || err.code === "EISDIR" || err.code === "EACCES" || err.code === "EPERM" || err.code === "ENOTDIR")) return null;
        throw err;
    }
}

export function collectMarkdownDocFiles(repoRoot, maxFiles = 500, opts = {}) {
    if (!repoRoot || !existsSync(repoRoot)) return [];
    const found = [];
    if (opts.repoCatalog?.byCategory?.doc) {
        for (const { relPath, absPath } of opts.repoCatalog.byCategory.doc) {
            if (found.length >= maxFiles) break;
            if (MARKDOWN_EXT_RE.test(relPath)) found.push({ relPath, absPath });
        }
    } else {
        const absRoot = resolve(repoRoot);
        const outRel = opts.outDir ? relPosix(absRoot, resolve(opts.outDir)).replace(/\/+$/, "") : "";
        const markerCache = new Map();
        for (const absPath of opts.walked ?? walkDir(absRoot)) {
            if (found.length >= maxFiles) break;
            if (!MARKDOWN_EXT_RE.test(absPath)) continue;
            const relPath = relPosix(absRoot, absPath);
            if (relPath === "plexer" || relPath.startsWith("plexer/")) continue;
            if (outRel && outRel !== ".." && !outRel.startsWith("../") && !outRel.startsWith("..\\") && (relPath === outRel || relPath.startsWith(`${outRel}/`))) continue;
            if (isNestedFixtureSubprojectPath(relPath, absRoot, { _markerCache: markerCache })) continue;
            found.push({ relPath, absPath });
        }
    }
    return found.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function firstMarkdownProseLine(lines) {
    let inFence = false;
    for (const raw of lines) {
        const t = raw.trim();
        if (/^(```|~~~)/.test(t)) {
            inFence = !inFence;
            continue;
        }
        if (inFence || !t || /^(---|===|\*\*\*|<!--|\[!\[|<img\b)/i.test(t) || /^#{1,6}\s+/.test(t)) continue;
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
    let inFence = false, cur = null;
    const flush = (endLine) => {
        if (!cur) return;
        const bodyLines = lines.slice(cur.startLine, endLine);
        const bodyText = searchBody(bodyLines.join("\n"), 5000);
        if (cur.name || bodyText) sections.push(makeDocSection(relPath, cur.startLine, endLine, cur.name, cur.breadcrumb, bodyLines, bodyText));
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^(```|~~~)/.test(line.trim())) {
            inFence = !inFence;
            continue;
        }
        const m = !inFence && line.match(/^(#{1,3})\s+(.+?)\s*#*\s*$/);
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

export function loadAskMarkdownDocs(repoRoot, includeDocs) {
    if (includeDocs === false) return { mdNodes: [], docsDigest: "disabled" };
    const mdNodes = [], mdHashItems = [];
    for (const { relPath, absPath } of collectMarkdownDocFiles(repoRoot)) {
        const raw = safeReadUtf8(absPath);
        if (raw === null) continue;
        mdHashItems.push([relPath, contentHash(raw)]);
        mdNodes.push(...parseMarkdownSections(relPath, raw));
    }
    return { mdNodes, docsDigest: digestDocHashes(mdHashItems) };
}

export function resolvePreloadedMarkdownDocs(markdownDocs, explicitDigest, prevDocsHash = undefined) {
    if (typeof explicitDigest === "string" && prevDocsHash !== undefined && prevDocsHash === explicitDigest) {
        return { mdNodes: [], docsDigest: explicitDigest };
    }
    const mdNodes = [], mdHashItems = [], rawEntries = [];
    for (const item of markdownDocs) {
        if (!item) continue;
        if (item.kind === "doc") {
            mdNodes.push(item);
            continue;
        }
        const relPath = item.relPath ?? item.path;
        if (!relPath) continue;
        let raw = typeof item.content === "string" ? item.content : typeof item.raw === "string" ? item.raw : null;
        const hasHash = typeof item.hash === "string";
        if (raw === null && item.absPath && !(hasHash && prevDocsHash !== undefined)) {
            raw = safeReadUtf8(item.absPath);
        }
        const hash = hasHash ? item.hash : raw !== null ? contentHash(raw) : null;
        if (hash === null) continue;
        if (!explicitDigest) mdHashItems.push([relPath, hash]);
        if (raw !== null || item.absPath) rawEntries.push({ relPath, raw, absPath: hasHash ? item.absPath : null });
    }
    const docsDigest = typeof explicitDigest === "string" ? explicitDigest : digestDocHashes(mdHashItems);
    if (prevDocsHash !== undefined && docsDigest === prevDocsHash) return { mdNodes: [], docsDigest };
    for (const e of rawEntries) {
        const raw = e.raw ?? (e.absPath ? safeReadUtf8(e.absPath) : null);
        if (raw !== null) mdNodes.push(...parseMarkdownSections(e.relPath, raw));
    }
    return { mdNodes, docsDigest };
}

export function scanMarkdownDocNodes(root, graph) {
    const files = root ? collectMarkdownDocFiles(root) : [];
    if (!files.length) return [];
    let stamp = "";
    for (const f of files) {
        try {
            const st = statSync(f.absPath);
            stamp += `${f.relPath}:${st.mtimeMs}:${st.size};`;
        } catch { /* ignore stat error */ }
    }
    if (graph?._mdDocCache?.stamp === stamp) return graph._mdDocCache.nodes;
    const nodes = files.flatMap((f) => {
        const content = safeReadUtf8(f.absPath);
        return content !== null ? parseMarkdownSections(f.relPath, content) : [];
    });
    if (graph) setHiddenProps(graph, { _mdDocCache: { stamp, nodes } });
    return nodes;
}
