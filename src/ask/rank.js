/**
 * Ranks symbols for a question. One ranking serves `explore`, `ask` and the prompt hook.
 *
 * The score is BM25 over each symbol's words (words.js). Code that runs counts more than declarations, and tests,
 * generated files and vendored files count less. A symbol the question names gets a bonus, or its many short callers
 * would rank above it. A symbol also gets part of the score of its best caller and callee, so a function between two
 * good matches rises.
 */
import { isFileLikeNode } from "../util/fs.js";
import { isDependencyPath, isGeneratedPath, isTestPath, pathUnderPrefix } from "../util/paths.js";
import { tellingWords } from "./relevance.js";
import { closestWord, openSearchIndex, readPairs, readSearchDocs } from "./search-index.js";
import { codeNames } from "./words.js";

const K1 = 1.2, B = 0.75;
const CALLABLE_KINDS = new Set(["function", "method", "constructor", "component", "hook"]);
/** In a schema the declarations are the code. */
const SCHEMA_FILE = /\.(?:graphql|gql|proto|prisma|sql|thrift)$/i;
const DECLARATION = 0.8, TEST = 0.3, TEST_ASKED_FOR = 0.6, NOT_OURS = 0.5;
const LINK = 0.3, SIMILAR = 0.25, NAMED = 0.5;
const RELATION_WEIGHT = { calls: 1, interface_dispatch: 0.9, instantiates: 0.8, overrides: 0.7, implements: 0.6, extends: 0.5, references: 0.45 };
/** Only the best matches lend their score. */
const LENDERS = 400;
const ABOUT_TESTS = /\b(?:tests?|specs?|fixtures?|mocks?|assert\w*)\b/i;

export function relationWeight(edge) {
    return edge.typeOnly || edge.broken ? 0 : RELATION_WEIGHT[edge.relation] ?? 0;
}

function factorOf(node, aboutTests) {
    return (CALLABLE_KINDS.has(node.kind) || SCHEMA_FILE.test(node.path) ? 1 : DECLARATION) * (!isTestPath(node.path) ? 1 : aboutTests ? TEST_ASKED_FOR : TEST)
        * (isGeneratedPath(node.path) || isDependencyPath(node.path) ? NOT_OURS : 1);
}

/** A longer word that nothing holds is taken for a typo. Shorter ones have too many neighbours to guess, and code is meant as written. */
const MIN_CORRECTED = 6;

/** @returns {{ found: Map<string, { node: object, score: number, matched: Set<string>, factor: number }>, rarity: Map<string, number> }} */
function scoreWords(store, { words, exact }, nodeOf, within, aboutTests) {
    const docs = readSearchDocs(store), found = new Map(), rarity = new Map();
    for (const asked of words) {
        let word = asked, pairs = readPairs(store, word, docs);
        if (!pairs.length && word.length >= MIN_CORRECTED && !exact.has(word)) {
            word = closestWord(store, asked) ?? asked;
            pairs = words.has(word) ? [] : readPairs(store, word, docs);
        }
        const holders = pairs.length / 2;
        const idf = Math.log(1 + docs.nodeIds.size / (holders + 1));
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

const bestScore = (found) => [...found.values()].reduce((max, { score }) => Math.max(max, score), 0);

/** Symbols that share a name share its bonus. */
function favorNamed(found, question, aboutTests) {
    const names = new Map([...codeNames(question)].map((name) => [name, []]));
    if (!names.size) return;
    for (const entry of found.values()) if (aboutTests || !isTestPath(entry.node.path)) names.get(entry.node.name)?.push(entry);
    const bonus = NAMED * bestScore(found);
    for (const entries of names.values()) for (const entry of entries) entry.score += bonus / entries.length;
}

/** Being close in meaning is worth up to a quarter of the best score. */
function addSimilar(found, similar, nodeOf) {
    const best = bestScore(found) || 1;
    similar.forEach((id, i) => {
        const node = nodeOf(id);
        if (!node) return;
        if (!found.has(id)) found.set(id, { node, score: 0, matched: new Set() });
        found.get(id).score += SIMILAR * best * factorOf(node, false) / (1 + i / 60);
    });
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
 * @param {{ nodeOf: (id: string) => object | undefined, idx: { outEdges: Map, inEdges: Map }, within?: string | string[], useLinks?: boolean, similar?: string[] }} graph
 *   `similar` holds the ids an embedding model finds closest to the question, best first.
 * @returns {{ ranked: { node: object, score: number, matched: Set<string> }[], rarity: Map<string, number>, isVague: boolean } | null}
 *   Best first, with the weight of each word searched for. Null when the index has to be built first.
 */
export function rank(outDir, question, { nodeOf, idx, within, useLinks = true, similar = [] }) {
    const store = openSearchIndex(outDir);
    if (!store) return null;
    const asked = tellingWords(question), aboutTests = ABOUT_TESTS.test(question);
    const { found, rarity } = scoreWords(store, asked, nodeOf, within, aboutTests);
    favorNamed(found, question, aboutTests);
    addSimilar(found, similar, nodeOf);
    if (useLinks) lendAlongLinks(found, idx, nodeOf, within);
    const ranked = [...found.values()].sort((a, b) => b.score - a.score || (a.node.id < b.node.id ? -1 : 1));
    return { ranked, rarity, isVague: asked.isVague };
}
