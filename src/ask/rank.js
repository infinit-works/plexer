/**
 * Ranks symbols for a question. One ranking serves `explore` and the prompt hook.
 *
 * The score is BM25 over each symbol's words (words.js). Code that runs counts more than declarations, and tests,
 * generated files and vendored files count less. A symbol the question names gets a bonus, or its many short callers
 * would rank above it. A symbol also gets part of the score of its best caller and callee, so a function between two
 * good matches rises.
 */
import { isFileLikeNode } from "../util/fs.js";
import { isDependencyPath, isGeneratedPath, isTestPath, pathUnderPrefix } from "../util/paths.js";
import { sectionFromId } from "./docs-md.js";
import { MAX_QUESTION, wordsOfQuestion } from "./relevance.js";
import { closestWord, openSearchIndex, readPairs, readSearchDocs } from "./search-index.js";
import { codeNames, nameWords, searchWords } from "./words.js";

const K1 = 1.2,
    B = 0.75;
const CALLABLE_KINDS = new Set(["function", "method", "constructor", "component", "hook"]);
const TYPE_KINDS = new Set(["type", "interface", "struct", "enum", "trait"]);
const CONST_KINDS = new Set(["constant", "variable", "field"]);
/** In a schema the declarations are the code. */
const SCHEMA_FILE = /\.(?:graphql|gql|proto|prisma|sql|thrift)$/i;
const DECLARATION = 0.8,
    DECL_ASKED_FOR = 1.05,
    TEST = 0.3,
    TEST_ASKED_FOR = 0.6,
    EXAMPLE = 0.35,
    EXAMPLE_ASKED_FOR = 0.75,
    NOT_OURS = 0.5;
const LINK = 0.3,
    LINK_SECOND = 0.2,
    OWNER_LINK = 0.35,
    FILE_COHERENCE = 0.05,
    NAMED = 0.5,
    NAMED_QUALIFIED = 0.85,
    NAME_MATCH_BONUS = 0.14;
const RELATION_WEIGHT = {
    calls: 1,
    interface_dispatch: 0.9,
    instantiates: 0.8,
    overrides: 0.7,
    implements: 0.6,
    extends: 0.5,
    references: 0.45,
};
/** Only the best matches lend their score. */
const LENDERS = 400;
export const ABOUT_TESTS = /\b(?:tests?|specs?|fixtures?|mocks?|assert\w*)\b/i;
export const ABOUT_EXAMPLES = /(?:^|[^\w])_?(?:examples?|demos?|samples?|bench(?:mark)?s?|perf)\b/i;
const ABOUT_TYPES =
    /\b(?:typedefs?|interfaces?|structs?|enums?|traits?|protocols?)\b|\b(?:which|what(?:'s|\s+is)?|ready-made)\s+(?:[a-z]+\s+)?types?\b/i;
const ABOUT_CONSTANTS =
    /\b(?:constants?|const|built-?in\s+list|default\s+(?:list|map|set|table|headers?|types?|values?))\b/i;
const ABOUT_CLASSES = /\b(?:class(?:es)?|exceptions?|error\s+class|subclass(?:es)?)\b/i;
export const EXAMPLE_OR_BENCH_PATH =
    /(?:^|\/)_?(?:examples?|benches|benchmarks?|samples?|demos?|perf[-_]?measures?)\//i;
export const TEST_SYMBOL_NAME = /^(?:test_|Test[A-Z]|bench_|Benchmark[A-Z])/;

export function relationWeight(edge) {
    return edge.typeOnly || edge.broken ? 0 : (RELATION_WEIGHT[edge.relation] ?? 0);
}

function productionFactor(node, aboutTests, aboutExamples) {
    const isTest = isTestPath(node.path) || TEST_SYMBOL_NAME.test(node.name ?? "");
    const isExample = EXAMPLE_OR_BENCH_PATH.test(node.path);
    return (
        (!isTest ? 1 : aboutTests ? TEST_ASKED_FOR : TEST) *
        (!isExample ? 1 : aboutExamples ? EXAMPLE_ASKED_FOR : EXAMPLE) *
        (isGeneratedPath(node.path) || isDependencyPath(node.path) ? NOT_OURS : 1)
    );
}

function kindFactor(node, intents) {
    if (CALLABLE_KINDS.has(node.kind) || SCHEMA_FILE.test(node.path)) return 1;
    if (intents.aboutTypes && TYPE_KINDS.has(node.kind)) return DECL_ASKED_FOR;
    if (intents.aboutConstants && CONST_KINDS.has(node.kind)) return DECL_ASKED_FOR;
    if ((intents.aboutClasses || intents.aboutTypes) && node.kind === "class") return 1.1;
    return DECLARATION;
}

function factorOf(node, intents) {
    return kindFactor(node, intents) * productionFactor(node, intents.aboutTests, intents.aboutExamples);
}

/**
 * A longer word that nothing holds is taken for a typo. Shorter ones have too many neighbours to guess, and code is
 * meant as written.
 */
const MIN_CORRECTED = 6;

/** An everyday word only decides between places that match the rest equally well. */
const EVERYDAY = 0.2;

/**
 * @returns {{ found: Map<string, { node: object, score: number, matched: Set<string>, factor: number }>, rarity:
 * Map<string, number>, corrected: Map<string, string>, size: number }} `size` counts the symbols searched.
 */
function scoreWords(store, { telling, everyday, exact }, nodeOf, within, intents) {
    const docs = readSearchDocs(store),
        found = new Map(),
        rarity = new Map(),
        corrected = new Map();
    const entryOf = (id) => {
        if (found.has(id)) return found.get(id);
        const node = nodeOf(id),
            isAsked = node && (!within || pathUnderPrefix(node.path, within));
        found.set(id, isAsked ? { node, score: 0, matched: new Set(), factor: factorOf(node, intents) } : null);
        return found.get(id);
    };
    const addWord = (word, pairs, share) => {
        const idf = Math.log(1 + docs.nodeIds.size / (pairs.length / 2 + 1));
        for (let i = 0; i < pairs.length; i += 2) {
            const entry = entryOf(docs.nodeIds.get(pairs[i])),
                weight = pairs[i + 1];
            if (!entry) continue;
            entry.score +=
                (share * entry.factor * idf * (weight * (K1 + 1))) /
                (weight + K1 * (1 - B + (B * docs.lengths.get(pairs[i])) / docs.average));
            if (share === 1) entry.matched.add(word);
        }
        return idf;
    };
    for (const asked of telling) {
        let word = asked,
            pairs = readPairs(store, word, docs.nodeIds);
        if (!pairs.length && word.length >= MIN_CORRECTED && !exact.has(word)) {
            word = closestWord(store, asked) ?? asked;
            if (word !== asked) corrected.set(asked, word);
            pairs = telling.has(word) ? [] : readPairs(store, word, docs.nodeIds);
        }
        rarity.set(word, addWord(word, pairs, 1));
    }
    for (const word of everyday) addWord(word, readPairs(store, word, docs.nodeIds), EVERYDAY);
    for (const [id, entry] of found) if (!entry) found.delete(id);
    return { found, rarity, corrected, size: docs.nodeIds.size };
}

/** Gently boosts symbols whose own name directly matches telling query words (countering BM25 TF saturation). */
function boostNameMatches(found, rarity, corrected) {
    const guessed = new Set(corrected.values());
    for (const entry of found.values()) {
        const { node, matched, factor } = entry;
        if (!matched.size || isFileLikeNode(node) || node.kind === "doc") continue;
        const nWords = new Set(nameWords(node.name));
        let nameIdf = 0;
        for (const word of matched) {
            if (guessed.has(word) || !nWords.has(word)) continue;
            nameIdf += rarity.get(word) ?? 0;
        }
        if (nameIdf > 0) entry.score += factor * NAME_MATCH_BONUS * nameIdf;
    }
}

/** Takes the sections of documents out, and returns those that match better than any code, best first. */
function takeSections(found) {
    const sections = [...found].filter(([, { node }]) => node.kind === "doc");
    for (const [id] of sections) found.delete(id);
    const best = bestScore(found);
    return sections
        .map(([, entry]) => entry)
        .filter(({ score }) => score > best)
        .sort((a, b) => b.score - a.score);
}

const bestScore = (found) => [...found.values()].reduce((max, { score }) => Math.max(max, score), 0);

/** Symbols that share a name share its bonus. Qualified names (`Owner.method`, `Owner::method`) focus the bonus. */
function favorNamed(found, question, intents) {
    const qualified = new Map();
    for (const [, owner, member] of question.matchAll(/\b([A-Za-z_$][\w$]*)(?:\.|::|#)([A-Za-z_$][\w$]*)\b/g)) {
        let owners = qualified.get(member);
        if (!owners) qualified.set(member, (owners = new Set()));
        owners.add(owner);
    }
    const names = new Map([...codeNames(question)].map((name) => [name, []]));
    if (!names.size) return [];
    for (const entry of found.values()) {
        const isTest = isTestPath(entry.node.path) || TEST_SYMBOL_NAME.test(entry.node.name ?? "");
        const isExample = EXAMPLE_OR_BENCH_PATH.test(entry.node.path);
        if ((intents.aboutTests || !isTest) && (intents.aboutExamples || !isExample))
            names.get(entry.node.name)?.push(entry);
    }
    const top = bestScore(found);
    for (const [name, entries] of names) {
        if (!entries.length) continue;
        const owners = qualified.get(name);
        const scoped = owners
            ? entries.filter(({ node }) => node.owner && owners.has(node.owner.split(/[.#]|::/).pop()))
            : [];
        const targets = scoped.length ? scoped : entries;
        const mult = scoped.length ? NAMED_QUALIFIED : NAMED;
        const denom = targets.length <= 4 ? Math.sqrt(targets.length) : targets.length;
        const bonus = (mult * top) / denom;
        for (const entry of targets) entry.score += bonus;
    }
    return [...names].filter(([, entries]) => entries.length).map(([name]) => name);
}

/** Lends each symbol a share of its top callers' and callees' scores, plus container and module coherence. */
function lendAlongLinks(found, idx, nodeOf, within, intents) {
    const lenders = [...found]
        .map(([id, { score }]) => [id, score])
        .sort((a, b) => b[1] - a[1])
        .slice(0, LENDERS);
    const asCallee = new Map(),
        asCaller = new Map(),
        asOwner = new Map();
    const recordTop2 = (map, target, val) => {
        if (val <= 0) return;
        const prev = map.get(target);
        if (!prev) map.set(target, [val, 0]);
        else if (val >= prev[0]) map.set(target, [val, prev[0]]);
        else if (val > prev[1]) prev[1] = val;
    };
    const wantContainer = intents.aboutClasses || intents.aboutTypes;
    for (const [id, score] of lenders) {
        for (const [edges, end, best] of [
            [idx.outEdges.get(id), "target", asCallee],
            [idx.inEdges.get(id), "source", asCaller],
        ]) {
            for (const edge of edges ?? []) {
                if (edge[end] === id) continue;
                const w = relationWeight(edge);
                if (w > 0) recordTop2(best, edge[end], w * score);
                else if (wantContainer && end === "source" && edge.relation === "contains") {
                    recordTop2(asOwner, edge.source, score);
                }
            }
        }
    }
    const credit = (id, share) => {
        const node = share > 0 ? nodeOf(id) : null;
        if (!node?.path || isFileLikeNode(node) || (within && !pathUnderPrefix(node.path, within))) return;
        if (!found.has(id)) found.set(id, { node, score: 0, matched: new Set() });
        found.get(id).score += share * productionFactor(node, intents.aboutTests, intents.aboutExamples);
    };
    for (const best of [asCallee, asCaller])
        for (const [id, [b1, b2]] of best) credit(id, LINK * (b1 + LINK_SECOND * b2));
    for (const [id, [b1]] of asOwner) {
        const node = nodeOf(id);
        if (node && (node.kind === "class" || TYPE_KINDS.has(node.kind))) credit(id, OWNER_LINK * b1);
    }
    // Gentle same-file coherence for matched production symbols in the highest-scoring modules.
    const fileTop = new Map();
    for (const [id, score] of lenders.slice(0, 40)) {
        const node = nodeOf(id);
        if (!node?.path || isFileLikeNode(node)) continue;
        if (productionFactor(node, intents.aboutTests, intents.aboutExamples) < 0.9) continue;
        fileTop.set(node.path, Math.max(fileTop.get(node.path) ?? 0, score));
    }
    for (const entry of found.values()) {
        if (!entry.matched.size || isFileLikeNode(entry.node)) continue;
        const fTop = fileTop.get(entry.node.path);
        if (fTop && entry.score < fTop) {
            entry.score +=
                FILE_COHERENCE * fTop * productionFactor(entry.node, intents.aboutTests, intents.aboutExamples);
        }
    }
}

/**
 * @param {string} outDir The index folder.
 * @param {string} question
 * @param {{ nodeOf: (id: string) => object | undefined, idx: { outEdges: Map, inEdges: Map }, within?: string |
 * string[] }} graph
 * @returns {{ ranked: { node: object, score: number, matched: Set<string> }[], rarity: Map<string, number>, corrected:
 * Map<string, string>, isVague: boolean, named: string[], sections: { node: object, score: number, matched: Set<string>
 * }[], size: number } | null}
 *   Best first, with the weight of each word searched for, and the words taken for typos. `sections` are places in
 *   documents that match better than any code. Null when the index has to be built first.
 */
export function rank(outDir, question, { nodeOf, idx, within, repoWords }) {
    const store = openSearchIndex(outDir);
    if (!store) return null;
    const text = question.slice(0, MAX_QUESTION),
        words = wordsOfQuestion(text, { repoWords }),
        intents = {
            aboutTests: ABOUT_TESTS.test(text),
            aboutExamples: ABOUT_EXAMPLES.test(text),
            aboutTypes: ABOUT_TYPES.test(text),
            aboutConstants: ABOUT_CONSTANTS.test(text),
            aboutClasses: ABOUT_CLASSES.test(text),
        };
    const { found, rarity, corrected, size } = scoreWords(
        store,
        words,
        (id) => nodeOf(id) ?? sectionFromId(id),
        within,
        intents,
    );
    const sections = takeSections(found);
    boostNameMatches(found, rarity, corrected);
    const named = favorNamed(found, text, intents);
    lendAlongLinks(found, idx, nodeOf, within, intents);
    const asWritten = (word) => text.match(/\w+/g).find((written) => searchWords(written).includes(word)) ?? word;
    const ranked = [...found.values()].sort((a, b) => b.score - a.score || (a.node.id < b.node.id ? -1 : 1));
    return {
        ranked,
        rarity,
        corrected: new Map([...corrected].map(([asked, word]) => [asWritten(asked), word])),
        isVague: words.isVague,
        named,
        sections,
        size,
    };
}
