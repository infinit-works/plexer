/** Markdown documentation discovery, section parsing, and digest helpers for `src/ask/*`. */
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { walkDir } from "../util/fs.js";
import { isNestedFixtureSubprojectPath, relPosix } from "../util/paths.js";

const MARKDOWN_EXT_RE = /\.mdx?$/i;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})/;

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

export function collectMarkdownDocFiles(repoRoot, maxFiles = 500, opts = {}) {
    if (!repoRoot || !existsSync(repoRoot)) return [];
    const absRoot = resolve(repoRoot);
    const outRel = opts.outDir ? relPosix(absRoot, resolve(opts.outDir)).replace(/\/+$/, "") : "";
    const outInside = Boolean(outRel && outRel !== ".." && !outRel.startsWith("../") && !outRel.startsWith("..\\"));
    const markerCache = new Map();
    const found = [];
    const consider = (relPath, absPath) => {
        if (!MARKDOWN_EXT_RE.test(relPath)) return;
        if (relPath === "plexer" || relPath.startsWith("plexer/")) return;
        if (outInside && (relPath === outRel || relPath.startsWith(`${outRel}/`))) return;
        if (isNestedFixtureSubprojectPath(relPath, absRoot, { _markerCache: markerCache })) return;
        if (found.length >= maxFiles) return;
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
    return found;
}

/** The word index stores only ids, so the id of a section holds everything an answer shows of it. */
const section = (path, span, name) => ({ id: `doc:${path}#${span}:${name}`, path, span, name, kind: "doc", signature: null, summary: null });

export function sectionFromId(id) {
    const [, path, span, name] = /^doc:(.+?)#(L\d+-L\d+):(.*)$/s.exec(id) ?? [];
    return path ? section(path, span, name) : undefined;
}

/** One node per heading of the first three levels, or one for a file without headings. */
export function markdownSections(path, content) {
    const lines = content.split(/\r?\n/), sections = [];
    let fence = null, start = 0, name = "";
    for (const [i, line] of lines.entries()) {
        const next = stepMarkdownFence(line.trim(), fence);
        fence = next.fence;
        const heading = next.isFenceLine || fence ? null : /^#{1,3}\s+(.+?)\s*#*\s*$/.exec(line);
        if (!heading) continue;
        if (start) sections.push(section(path, `L${start}-L${i}`, name));
        start = i + 1;
        name = heading[1].trim();
    }
    if (start) sections.push(section(path, `L${start}-L${lines.length}`, name));
    else if (content.trim()) sections.push(section(path, `L1-L${lines.length}`, basename(path).replace(MARKDOWN_EXT_RE, "")));
    return sections;
}
