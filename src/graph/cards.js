import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pushMap, relPosix } from "../util/paths.js";
import { CACHE_DIR, GRAPH_DIR } from "../context/node-file.js";
import { isArtifactNode } from "../context/symbol-query.js";
import { isSensitiveOrDotPath, spanStart } from "../util/spans.js";
import { buildRepoMap, formatRepoMap } from "./map.js";

const INDEX_FILE = "INDEX.md";

function cardPathFor(absOut, sourcePath, keepExt = false) {
    if (typeof sourcePath !== "string" || !sourcePath || isSensitiveOrDotPath(sourcePath)) return null;
    const target = resolve(absOut, `${keepExt ? sourcePath : sourcePath.replace(/\.[^./]+$/, "")}.md`);
    const rel = relPosix(absOut, target);
    return !rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel) || isSensitiveOrDotPath(rel) ? null : target;
}

const oneLiner = (node) => node.summary?.trim().split("\n")[0].trim() || node.signature?.trim() || "";

function renderCard(sourcePath, fileNode, symbols) {
    const lines = [`# ${sourcePath}`, ""];
    const summary = fileNode ? oneLiner(fileNode) : "";
    if (summary) lines.push(summary, "");
    const sorted = [...symbols].sort((a, b) => spanStart(a.span) - spanStart(b.span) || a.name.localeCompare(b.name));
    for (const n of sorted) {
        const desc = oneLiner(n);
        lines.push(`- ${n.name} · ${n.kind} · ${n.span}${desc ? ` — ${desc}` : ""}`);
    }
    if (!sorted.length) lines.push("_No extracted symbols in this file._");
    return `${lines.join("\n")}\n`;
}

function pruneStaleCardsAndDirs(absOut, written) {
    let pruned = 0;
    const walk = (dir) => {
        let empty = true;
        for (const e of readdirSync(dir, { withFileTypes: true })) {
            if (dir === absOut && (e.name === CACHE_DIR || e.name === GRAPH_DIR)) { empty = false; continue; }
            const full = join(dir, e.name);
            if (e.isDirectory()) {
                if (walk(full)) rmSync(full, { recursive: true, force: true });
                else empty = false;
            } else if (e.isFile() && e.name.endsWith(".md") && !(dir === absOut && e.name === INDEX_FILE) && !written.has(full)) {
                rmSync(full);
                pruned++;
            } else {
                empty = false;
            }
        }
        return empty;
    };
    if (existsSync(absOut)) walk(absOut);
    return pruned;
}

export function writeCards(graph, outDir) {
    const absOut = resolve(outDir);
    if (existsSync(absOut) && lstatSync(absOut).isSymbolicLink()) {
        throw new Error(`refusing to write cards into symlinked directory: ${outDir}`);
    }
    const byPath = new Map(), stemCounts = new Map();
    for (const n of graph.nodes) {
        if (!n || typeof n.path !== "string" || !n.path || isArtifactNode(n)) continue;
        if (!byPath.has(n.path)) {
            const stem = n.path.replace(/\.[^./]+$/, "");
            stemCounts.set(stem, (stemCounts.get(stem) ?? 0) + 1);
        }
        pushMap(byPath, n.path, n);
    }
    const written = new Set(), files = [];
    for (const [sourcePath, group] of byPath) {
        const cardPath = cardPathFor(absOut, sourcePath, (stemCounts.get(sourcePath.replace(/\.[^./]+$/, "")) ?? 0) > 1);
        if (!cardPath) continue;
        const fileNode = group.find((n) => n.kind === "file");
        const symbols = group.filter((n) => n.kind !== "file");
        mkdirSync(dirname(cardPath), { recursive: true });
        if (existsSync(cardPath) && lstatSync(cardPath).isSymbolicLink()) continue;
        writeFileSync(cardPath, renderCard(sourcePath, fileNode, symbols));
        written.add(cardPath);
        files.push({ card: relPosix(absOut, cardPath), path: sourcePath, symbols: symbols.length });
    }
    const pruned = pruneStaleCardsAndDirs(absOut, written);
    files.sort((a, b) => a.card.localeCompare(b.card));
    return { written: written.size, pruned, files };
}

export function writeIndex(outDir, files, graph) {
    const lines = ["# plexer — repo map", ""];
    if (graph?.nodes?.length > 0) {
        const mapText = formatRepoMap(buildRepoMap(graph)).trim();
        if (mapText) lines.push("## Architecture", "", mapText, "");
    }
    if (files.length) {
        const withSymbols = files.filter((f) => f && typeof f === "object" && f.symbols > 0).length;
        lines.push(`## Files (${files.length} cards, ${withSymbols} with symbols)`, "");
    }
    writeFileSync(join(resolve(outDir), INDEX_FILE), lines.join("\n"));
}
