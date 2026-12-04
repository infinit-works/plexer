/**
 * Markdown documentation discovery, section parsing, and digest helpers for `src/ask/*`.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { listRepoFiles } from "../graph/source-files.js";
import { contentHash, searchBody } from "../util/id.js";

export const MAX_ASK_DOC_FILES = 500;

/** Collect all non-ignored `.md` and `.mdx` files across `repoRoot` (bounded) via unified `listRepoFiles`. */
export function collectMarkdownDocFiles(repoRoot, maxFiles = MAX_ASK_DOC_FILES, opts = {}) {
    if (!repoRoot || !existsSync(repoRoot))
        return [];
    const catalog = opts.repoCatalog ?? listRepoFiles(repoRoot, {
        outDir: opts.outDir,
        walked: opts.walked,
    });
    const found = [];
    for (const item of catalog.byCategory.doc) {
        if (found.length >= maxFiles)
            break;
        const lower = item.relPath.toLowerCase();
        if (lower.endsWith(".md") || lower.endsWith(".mdx")) {
            found.push({ relPath: item.relPath, absPath: item.absPath });
        }
    }
    return found.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

export function digestDocHashes(items) {
    if (!items || items.length === 0)
        return "empty";
    return contentHash(items.map(([rel, hash]) => `${rel}\0${hash}`).join("\n"));
}

/**
 * Deterministic digest over markdown docs (`README.md`, `readme.md`, `docs/**\/*.md`)
 * so `buildGraph` detects `.md`-only edits/additions/deletions without scanning `.wiring`.
 */
export function computeMarkdownDocsDigest(repoRoot) {
    const mdFiles = collectMarkdownDocFiles(repoRoot);
    const items = [];
    for (const { relPath, absPath } of mdFiles) {
        try {
            const raw = readFileSync(absPath, "utf8");
            items.push([relPath, contentHash(raw)]);
        }
        catch {
            /* ignore unreadable doc */
        }
    }
    return digestDocHashes(items);
}

function slugHeading(text) {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48) || "section";
}

function firstMarkdownProseLine(lines) {
    let inFence = false;
    for (const raw of lines) {
        const t = raw.trim();
        if (/^(```|~~~)/.test(t)) {
            inFence = !inFence;
            continue;
        }
        if (inFence || !t)
            continue;
        if (/^(---|===|\*\*\*|<!--|\[!\[|<img\b)/i.test(t))
            continue;
        if (/^#{1,6}\s+/.test(t))
            continue;
        return t.replace(/^[-*+]\s+/, "").slice(0, 220);
    }
    return "";
}

/**
 * Split a markdown file into H1-H3 sections (`kind: "doc"`).
 * Uses `{ name: heading, signature: breadcrumb, summary: firstProseLine, body_text, exported: true }`.
 */
function buildMarkdownDocSection(relPath, lines, cur, endLine) {
    if (!cur) return null;
    const bodyLines = lines.slice(cur.startLine, endLine);
    const bodyText = searchBody(bodyLines.join("\n"), 5000);
    if (!cur.name && !bodyText) return null;
    return {
        id: `doc:${relPath}#${cur.startLine}:${slugHeading(cur.name)}`,
        path: relPath,
        kind: "doc",
        name: cur.name,
        span: `L${cur.startLine}-L${Math.max(cur.startLine, endLine)}`,
        signature: cur.breadcrumb,
        summary: firstMarkdownProseLine(bodyLines) || null,
        exported: true,
        body_text: bodyText,
    };
}

export function parseMarkdownSections(relPath, content) {
    if (!content) return [];
    const lines = content.split(/\r?\n/);
    const sections = [];
    const stack = ["", "", ""];
    let inFence = false;
    let cur = null;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^(```|~~~)/.test(line.trim())) { inFence = !inFence; continue; }
        if (inFence) continue;
        const m = line.match(/^(#{1,3})\s+(.+?)\s*#*\s*$/);
        if (!m) continue;
        const flushed = buildMarkdownDocSection(relPath, lines, cur, i);
        if (flushed) sections.push(flushed);
        const level = m[1].length;
        const heading = m[2].trim();
        stack[level - 1] = heading;
        for (let k = level; k < 3; k++) stack[k] = "";
        cur = { startLine: i + 1, name: heading, breadcrumb: stack.filter(Boolean).join(" > ") || heading };
    }
    const tail = buildMarkdownDocSection(relPath, lines, cur, lines.length);
    if (tail) sections.push(tail);
    if (sections.length > 0) return sections;

    const text = searchBody(content, 5000);
    if (!text) return sections;
    const fallbackName = basename(relPath).replace(/\.mdx?$/i, "");
    sections.push({
        id: `doc:${relPath}#1:${slugHeading(fallbackName)}`,
        path: relPath,
        kind: "doc",
        name: fallbackName,
        span: `L1-L${Math.max(1, lines.length)}`,
        signature: relPath,
        summary: firstMarkdownProseLine(lines) || null,
        exported: true,
        body_text: text,
    });
    return sections;
}

export function loadAskMarkdownDocs(repoRoot, includeDocs) {
    if (includeDocs === false)
        return { mdNodes: [], docsDigest: "disabled" };
    const mdFiles = collectMarkdownDocFiles(repoRoot);
    const mdNodes = [];
    const mdHashItems = [];
    for (const { relPath, absPath } of mdFiles) {
        try {
            const raw = readFileSync(absPath, "utf8");
            mdHashItems.push([relPath, contentHash(raw)]);
            mdNodes.push(...parseMarkdownSections(relPath, raw));
        }
        catch {
            /* ignore unreadable doc */
        }
    }
    return { mdNodes, docsDigest: digestDocHashes(mdHashItems) };
}

function safeReadMarkdownUtf8(absPath) {
    try {
        return readFileSync(absPath, "utf8");
    } catch {
        return null;
    }
}

function collectMarkdownRawEntry(item, explicitDigest, prevDocsHash, mdNodes, mdHashItems, rawEntries) {
    if (!item) return;
    if (item.kind === "doc") { mdNodes.push(item); return; }
    const relPath = item.relPath ?? item.path;
    if (!relPath) return;
    let raw = typeof item.content === "string" ? item.content : typeof item.raw === "string" ? item.raw : null;
    if (raw === null && item.absPath && !(explicitDigest && prevDocsHash !== undefined) && !(item.hash && prevDocsHash !== undefined)) {
        raw = safeReadMarkdownUtf8(item.absPath);
    }
    if (typeof item.hash === "string") {
        if (!explicitDigest) mdHashItems.push([relPath, item.hash]);
        if (raw !== null || item.absPath) rawEntries.push({ relPath, raw, absPath: item.absPath });
    } else if (raw !== null) {
        if (!explicitDigest) mdHashItems.push([relPath, contentHash(raw)]);
        rawEntries.push({ relPath, raw, absPath: null });
    }
}

export function resolvePreloadedMarkdownDocs(markdownDocs, explicitDigest, prevDocsHash = undefined) {
    if (typeof explicitDigest === "string" && prevDocsHash !== undefined && prevDocsHash === explicitDigest) {
        return { mdNodes: [], docsDigest: explicitDigest };
    }
    const mdNodes = [];
    const mdHashItems = [];
    const rawEntries = [];
    for (const item of markdownDocs) {
        collectMarkdownRawEntry(item, explicitDigest, prevDocsHash, mdNodes, mdHashItems, rawEntries);
    }
    const docsDigest = typeof explicitDigest === "string" ? explicitDigest : digestDocHashes(mdHashItems);
    if (prevDocsHash !== undefined && docsDigest === prevDocsHash) {
        return { mdNodes: [], docsDigest };
    }
    for (const entry of rawEntries) {
        const raw = entry.raw !== null ? entry.raw : entry.absPath ? safeReadMarkdownUtf8(entry.absPath) : null;
        if (raw !== null) mdNodes.push(...parseMarkdownSections(entry.relPath, raw));
    }
    return { mdNodes, docsDigest };
}

/** Stat-cached markdown section scanner used on legacy fallback paths when SQLite `ask_docs` is absent. */
export function scanMarkdownDocNodes(root, graph) {
    if (!root)
        return [];
    const files = collectMarkdownDocFiles(root);
    if (files.length === 0)
        return [];
    let stamp = "";
    for (const f of files) {
        try {
            const st = statSync(f.absPath);
            stamp += `${f.relPath}:${st.mtimeMs}:${st.size};`;
        }
        catch {
            /* ignore stat error */
        }
    }
    if (graph?._mdDocCache?.stamp === stamp)
        return graph._mdDocCache.nodes;
    const nodes = [];
    for (const f of files) {
        try {
            const content = readFileSync(f.absPath, "utf8");
            nodes.push(...parseMarkdownSections(f.relPath, content));
        }
        catch {
            /* ignore unreadable markdown file */
        }
    }
    if (graph) {
        Object.defineProperty(graph, "_mdDocCache", {
            value: { stamp, nodes },
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
    return nodes;
}
