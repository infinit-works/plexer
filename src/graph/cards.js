import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pushMap, relPosix } from "../util/paths.js";
import { canWriteCard, readCardManifest, updateCardManifest } from "../util/card-ownership.js";
import { contentHash } from "../util/id.js";
import { isGeneratedIndex } from "../util/cache-target.js";
import { isArtifactNode } from "../context/symbol-query.js";
import { isSensitiveOrDotPath, spanStart } from "../util/spans.js";
import { buildRepoMap, formatRepoMap } from "./map.js";

const INDEX_FILE = "INDEX.md";
const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";
const foldCardKey = (s) => (CASE_INSENSITIVE_FS ? s.toLowerCase() : s);

function cardPathFor(absOut, sourcePath, keepExt = false) {
    if (typeof sourcePath !== "string" || !sourcePath || isSensitiveOrDotPath(sourcePath)) return null;
    const target = resolve(absOut, `${keepExt ? sourcePath : sourcePath.replace(/\.[^./]+$/, "")}.md`);
    const rel = relPosix(absOut, target);
    return !rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel) || isSensitiveOrDotPath(rel) ? null : target;
}

function disambiguateCardPath(absOut, cardPath, usedCards) {
    let candidate = cardPath;
    let rel = relPosix(absOut, candidate);
    let key = foldCardKey(rel);
    if (!usedCards.has(key) && key !== foldCardKey(INDEX_FILE)) {
        usedCards.add(key);
        return { cardPath: candidate, card: rel };
    }
    const base = candidate.endsWith(".md") ? candidate.slice(0, -3) : candidate;
    for (let n = 2; n < 10_000; n++) {
        candidate = `${base}~${n}.md`;
        rel = relPosix(absOut, candidate);
        key = foldCardKey(rel);
        if (!usedCards.has(key) && key !== foldCardKey(INDEX_FILE)) {
            usedCards.add(key);
            return { cardPath: candidate, card: rel };
        }
    }
    return null;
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

export function writeCards(graph, outDir) {
    const absOut = resolve(outDir);
    if (lstatSync(absOut, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`refusing to write cards into symlinked directory: ${outDir}`);
    }
    const byPath = new Map(), stemCounts = new Map();
    for (const n of graph.nodes) {
        if (!n || typeof n.path !== "string" || !n.path || isArtifactNode(n)) continue;
        if (!byPath.has(n.path)) {
            const stemKey = foldCardKey(n.path.replace(/\.[^./]+$/, ""));
            stemCounts.set(stemKey, (stemCounts.get(stemKey) ?? 0) + 1);
        }
        pushMap(byPath, n.path, n);
    }
    const previous = readCardManifest(absOut), written = new Map(), files = [], usedCards = new Set();
    let skipped = 0;
    const sortedPaths = [...byPath.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const sourcePath of sortedPaths) {
        const group = byPath.get(sourcePath);
        const stem = sourcePath.replace(/\.[^./]+$/, "");
        const reserved = stem.toLowerCase() === "index";
        const rawCardPath = cardPathFor(absOut, sourcePath, reserved || (stemCounts.get(foldCardKey(stem)) ?? 0) > 1);
        if (!rawCardPath) { skipped++; continue; }
        const chosen = disambiguateCardPath(absOut, rawCardPath, usedCards);
        if (!chosen) { skipped++; continue; }
        const { cardPath, card } = chosen;
        const fileNode = group.find((n) => n.kind === "file");
        const symbols = group.filter((n) => n.kind !== "file");
        const text = renderCard(sourcePath, fileNode, symbols);
        const hash = contentHash(text);
        if (!canWriteCard(absOut, cardPath, previous.get(card) ?? hash)) { skipped++; continue; }
        mkdirSync(dirname(cardPath), { recursive: true });
        writeFileSync(cardPath, text);
        written.set(card, hash);
        files.push({ card, path: sourcePath, symbols: symbols.length });
    }
    const pruned = updateCardManifest(absOut, previous, written);
    files.sort((a, b) => (a.card < b.card ? -1 : a.card > b.card ? 1 : 0));
    return { written: written.size, pruned, skipped, files };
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
    const file = join(resolve(outDir), INDEX_FILE);
    if (lstatSync(file, { throwIfNoEntry: false }) && !isGeneratedIndex(file)) throw new Error(`Refusing to overwrite ${file}`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${lines.join("\n")}\n`);
}
