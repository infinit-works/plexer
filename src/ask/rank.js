/**
 * Ranks symbols for a question. One ranking serves `explore`, `ask` and the prompt hook.
 *
 * The score is BM25 over each symbol's words (words.js). Code that runs counts more than declarations, and tests,
 * generated files and vendored files count less. A symbol also gets part of the score of its best caller and callee,
 * so a function between two good matches rises.
 */
import { openSqliteStore } from "../storage/sqlite-store.js";
import { isFileLikeNode } from "../util/fs.js";
import { isDependencyPath, isGeneratedPath, isTestPath, pathUnderPrefix } from "../util/paths.js";
import { readPairs, readSearchDocs } from "./search-index.js";
import { searchWords } from "./words.js";

const K1 = 1.2, B = 0.75;
const CALLABLE_KINDS = new Set(["function", "method", "constructor", "component", "hook"]);
const DECLARATION = 0.5, TEST = 0.3, NOT_OURS = 0.5;
const LINK = 0.3;
const RELATION_WEIGHT = { calls: 1, interface_dispatch: 0.9, instantiates: 0.8, overrides: 0.7, implements: 0.6, extends: 0.5, references: 0.45 };
/** Only the best matches lend their score. */
const LENDERS = 400;
const ABOUT_TESTS = /\b(?:tests?|specs?|fixtures?|mocks?|assert\w*)\b/i;

export function relationWeight(edge) {
    return edge.typeOnly || edge.broken ? 0 : RELATION_WEIGHT[edge.relation] ?? 0;
}

function factorOf(node, aboutTests) {
    return (CALLABLE_KINDS.has(node.kind) ? 1 : DECLARATION) * (!aboutTests && isTestPath(node.path) ? TEST : 1)
        * (isGeneratedPath(node.path) || isDependencyPath(node.path) ? NOT_OURS : 1);
}

/** @returns {Map<string, { score: number, matched: Set<string> }>} */
function scoreWords(store, words, nodeOf, within, aboutTests) {
    const docs = readSearchDocs(store), found = new Map(), rarity = new Map();
    for (const word of words) {
        const pairs = readPairs(store, word, docs), holders = pairs.length / 2;
        const idf = Math.log(1 + (docs.nodeIds.size - holders + 0.5) / (holders + 0.5));
        rarity.set(word, idf);
        for (let i = 0; i < pairs.length; i += 2) {
            const id = docs.nodeIds.get(pairs[i]), weight = pairs[i + 1];
            let entry = found.get(id);
            if (entry === undefined) {
                const node = nodeOf(id);
                entry = node && (!within || pathUnderPrefix(node.path, within)) ? { node, score: 0, matched: new Set(), factor: factorOf(node, aboutTests) } : null;
                found.set(id, entry);
            }
            if (!entry) continue;
            entry.score += entry.factor * idf * (weight * (K1 + 1)) / (weight + K1 * (1 - B + B * docs.lengths.get(pairs[i]) / docs.average));
            entry.matched.add(word);
        }
    }
    for (const [id, entry] of found) if (!entry) found.delete(id);
    return { found, rarity };
}

/** Lends each symbol a share of its best caller's and best callee's score. */
function lendAlongLinks(found, idx, nodeOf, within) {
    const lenders = [...found].map(([id, { score }]) => [id, score]).sort((a, b) => b[1] - a[1]).slice(0, LENDERS);
    const asCallee = new Map(), asCaller = new Map();
    for (const [id, score] of lenders) {
        for (const [edges, end, best] of [[idx.outEdges.get(id), "target", asCallee], [idx.inEdges.get(id), "source", asCaller]]) {
            for (const edge of edges ?? []) if (edge[end] !== id) best.set(edge[end], Math.max(best.get(edge[end]) ?? 0, relationWeight(edge) * score));
        }
    }
    for (const best of [asCallee, asCaller]) for (const [id, share] of best) {
        const node = share > 0 ? nodeOf(id) : null;
        if (!node?.path || isFileLikeNode(node) || (within && !pathUnderPrefix(node.path, within))) continue;
        if (!found.has(id)) found.set(id, { node, score: 0, matched: new Set() });
        found.get(id).score += LINK * share;
    }
}

/**
 * @param {string} outDir The index folder.
 * @param {string} question
 * @param {{ nodeOf: (id: string) => object | undefined, idx: { outEdges: Map, inEdges: Map }, within?: string | string[] }} graph
 * @returns {{ ranked: { node: object, score: number, matched: Set<string> }[], rarity: Map<string, number> }} Best first. `rarity` weighs the question's words.
 */
export function rank(outDir, question, { nodeOf, idx, within }) {
    const store = openSqliteStore(outDir, { create: false, readOnly: true });
    if (!store) return { ranked: [], rarity: new Map() };
    const { found, rarity } = scoreWords(store, new Set(searchWords(question)), nodeOf, within, ABOUT_TESTS.test(question));
    lendAlongLinks(found, idx, nodeOf, within);
    const ranked = [...found.values()].sort((a, b) => b.score - a.score || (a.node.id < b.node.id ? -1 : 1));
    return { ranked, rarity };
}
