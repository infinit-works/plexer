/**
 * Ranks symbols for a question. One ranking serves `explore` and the prompt hook.
 *
 * The score is BM25 over each symbol's words (words.js). Code that runs counts more than declarations, and tests,
 * generated files and vendored files count less. A symbol the question names gets a bonus, or its many short callers
 * would rank above it. A symbol also gets part of the score of its best caller and callee, so a function between two
 * good matches rises.
 */
import { resolve } from "node:path";
import { getSqliteMeta, prepareStmt, registerSqliteQueryCacheInvalidator } from "../storage/sqlite-store.js";
import { isFileLikeNode, lruMapSet, registerGraphCacheClearer } from "../util/fs.js";
import { isArtifactNode } from "../util/graph-types.js";
import { isDependencyPath, isGeneratedPath, isTestPath, pathUnderPrefix } from "../util/paths.js";
import { fileReader, parseNodeSpan } from "../util/spans.js";
import { sectionFromId } from "./docs-md.js";
import { MAX_QUESTION, wordsOfQuestion } from "./relevance.js";
import { closestWord, openSearchIndex, readPairs, readSearchDocs } from "./search-index.js";
import { codeNames, isCompound, nameWords, searchWords, startWithComment } from "./words.js";

const K1 = 1.2,
    B = 0.75;
const CENTRALITY_ALPHA = 0.11;
const PAGERANK_DAMPING = 0.85;
const PAGERANK_ITERS = 10;
const CENTRALITY_RELATIONS = new Set(["calls", "imports", "extends", "implements"]);
const MAX_SEARCH_CACHE_REPOS = 8;
const MAX_CACHED_POSTINGS = 2048;
const MAX_CACHED_CLOSEST = 256;
const searchIndexCache = new Map();

function invalidateSearchIndexCache(outDir) {
    if (outDir === undefined || outDir === null) {
        searchIndexCache.clear();
        return;
    }
    searchIndexCache.delete(resolve(String(outDir)));
}

registerGraphCacheClearer(invalidateSearchIndexCache);
registerSqliteQueryCacheInvalidator(invalidateSearchIndexCache);

function readSearchStamp(store) {
    return {
        graphVersion: getSqliteMeta(store, "graph_version") ?? "",
        searchLastId: getSqliteMeta(store, "search_last_id") ?? "",
        dataVersion: Number(prepareStmt(store, "PRAGMA data_version").get()?.data_version ?? 0),
        dev: store.dev ?? null,
        ino: store.ino ?? null,
    };
}

function sameSearchStamp(a, b) {
    return (
        a.graphVersion === b.graphVersion &&
        a.searchLastId === b.searchLastId &&
        a.dataVersion === b.dataVersion &&
        a.dev === b.dev &&
        a.ino === b.ino
    );
}

function getHotSearchState(outDir, store) {
    const key = resolve(outDir);
    const stamp = readSearchStamp(store);
    const hit = searchIndexCache.get(key);
    if (hit && sameSearchStamp(hit.stamp, stamp)) {
        searchIndexCache.delete(key);
        searchIndexCache.set(key, hit);
        return { hot: hit, cached: true };
    }
    const entry = {
        stamp,
        docs: readSearchDocs(store),
        postings: new Map(),
        closest: new Map(),
        centrality: null,
        centralityKey: "",
        centralityInEdgesRef: null,
    };
    lruMapSet(searchIndexCache, key, entry, MAX_SEARCH_CACHE_REPOS);
    return { hot: entry, cached: false };
}

function readCachedPosting(hot, store, word) {
    const hit = hot.postings.get(word);
    if (hit) {
        hot.postings.delete(word);
        hot.postings.set(word, hit);
        return hit;
    }
    const pairs = readPairs(store, word, hot.docs.nodeIds);
    const idf = Math.log(1 + hot.docs.nodeIds.size / (pairs.length / 2 + 1));
    const entry = { pairs, idf };
    lruMapSet(hot.postings, word, entry, MAX_CACHED_POSTINGS);
    return entry;
}

function readCachedClosest(hot, store, asked) {
    if (hot.closest.has(asked)) return hot.closest.get(asked);
    const hit = closestWord(store, asked) ?? null;
    lruMapSet(hot.closest, asked, hit, MAX_CACHED_CLOSEST);
    return hit;
}

function isProductionCentralityNode(node) {
    if (!node) return true;
    if (node.kind === "doc") return false;
    const p = node.path ?? "";
    if (!p) return true;
    return !(
        isTestPath(p) ||
        TEST_SYMBOL_NAME.test(node.name ?? "") ||
        EXAMPLE_OR_BENCH_PATH.test(p) ||
        isGeneratedPath(p) ||
        isDependencyPath(p)
    );
}

function collectCentralityEdges(inEdges, nodeOf) {
    const idToIdx = new Map();
    const ids = [];
    const srcArr = [];
    const tgtArr = [];
    const intern = (id) => {
        let i = idToIdx.get(id);
        if (i === undefined) {
            i = ids.length;
            idToIdx.set(id, i);
            ids.push(id);
        }
        return i;
    };
    for (const [targetId, edges] of inEdges) {
        const tgtNode = nodeOf?.(targetId);
        if (tgtNode && !isProductionCentralityNode(tgtNode)) continue;
        for (const edge of edges ?? []) {
            if (!edge || edge.broken || edge.source === targetId || !CENTRALITY_RELATIONS.has(edge.relation)) continue;
            const srcNode = nodeOf?.(edge.source);
            if (srcNode && !isProductionCentralityNode(srcNode)) continue;
            if (srcNode?.path && tgtNode?.path && srcNode.path === tgtNode.path) continue;
            srcArr.push(intern(edge.source));
            tgtArr.push(intern(targetId));
        }
    }
    return { ids, srcArr, tgtArr };
}

function computeGraphCentrality(idx, nodeOf) {
    const inEdges = idx?.inEdges;
    if (!inEdges?.size) return new Map();
    const { ids, srcArr, tgtArr } = collectCentralityEdges(inEdges, nodeOf);
    const n = ids.length;
    if (n === 0 || srcArr.length === 0) return new Map();

    const inDeg = new Int32Array(n);
    const outDeg = new Int32Array(n);
    for (let k = 0; k < srcArr.length; k++) {
        outDeg[srcArr[k]] += 1;
        inDeg[tgtArr[k]] += 1;
    }

    let pr = new Float64Array(n).fill(1 / n);
    let next = new Float64Array(n);
    const invN = 1 / n;
    for (let iter = 0; iter < PAGERANK_ITERS; iter++) {
        let dangling = 0;
        for (let i = 0; i < n; i++) if (outDeg[i] === 0) dangling += pr[i];
        const base = (1 - PAGERANK_DAMPING) * invN + PAGERANK_DAMPING * dangling * invN;
        next.fill(base);
        for (let k = 0; k < srcArr.length; k++) {
            const s = srcArr[k];
            next[tgtArr[k]] += (PAGERANK_DAMPING * pr[s]) / outDeg[s];
        }
        const tmp = pr;
        pr = next;
        next = tmp;
    }

    const raw = new Float64Array(n);
    let maxRaw = 0;
    for (let i = 0; i < n; i++) {
        if (inDeg[i] <= 0) continue;
        const val = 0.5 * Math.log1p(pr[i] * n) + 0.5 * Math.log1p(inDeg[i]);
        raw[i] = val;
        if (val > maxRaw) maxRaw = val;
    }
    const centrality = new Map();
    if (maxRaw > 0) {
        for (let i = 0; i < n; i++) {
            if (raw[i] > 0) centrality.set(ids[i], raw[i] / maxRaw);
        }
    }
    return centrality;
}

function getCachedCentrality(hot, idx, nodeOf) {
    if (!idx?.inEdges) return null;
    const key = `${hot.stamp.graphVersion}|${idx.inEdges.size}|${idx.outEdges?.size ?? 0}`;
    if (hot.centrality && hot.centralityInEdgesRef === idx.inEdges && hot.centralityKey === key) return hot.centrality;
    const centrality = computeGraphCentrality(idx, nodeOf);
    hot.centrality = centrality;
    hot.centralityKey = key;
    hot.centralityInEdgesRef = idx.inEdges;
    return centrality;
}

function isCentralityTargetAllowed(node, intents) {
    if (!node) return false;
    if (isFileLikeNode(node)) return Boolean(intents?.aboutTopLevel);
    if (intents?.aboutTypes) return TYPE_KINDS.has(node.kind);
    if (intents?.aboutConstants) return CONST_KINDS.has(node.kind);
    if (intents?.aboutClasses) return node.kind === "class";
    return true;
}

function applyCentralityPrior(found, centrality, intents) {
    if (!centrality?.size) return;
    for (const [id, entry] of found) {
        if (!entry || entry.score <= 0 || !entry.matched.size) continue;
        if (!isCentralityTargetAllowed(entry.node, intents)) continue;
        const c = centrality.get(id);
        if (c > 0) entry.score *= 1 + CENTRALITY_ALPHA * c;
    }
}

/**
 * Warms the hot-RAM inverted index docs table and static graph centrality prior for `outDir`.
 * Keyed by `graph_version` / SQLite data revision; safe to call during daemon graph load or idle prefetch.
 */
export function warmSearchIndexCache(outDir, graph = null) {
    const store = openSearchIndex(outDir);
    if (!store) return null;
    const { hot, cached } = getHotSearchState(outDir, store);
    let centrality = hot.centrality;
    if (graph?._inEdges) {
        const idx = { inEdges: graph._inEdges, outEdges: graph._outEdges };
        const nodeOf = (id) => graph._byId?.get(id);
        centrality = getCachedCentrality(hot, idx, nodeOf);
    }
    return {
        graphVersion: hot.stamp.graphVersion,
        docCount: hot.docs.nodeIds.size,
        cachedPostings: hot.postings.size,
        centrality,
        cached,
    };
}
const CALLABLE_KINDS = new Set(["function", "method", "constructor", "component", "hook"]);
const TYPE_KINDS = new Set(["type", "interface", "struct", "enum", "trait"]);
const CONST_KINDS = new Set(["constant", "variable", "field"]);
const TOP_LEVEL_DECL_KINDS = new Set(["constant", "variable"]);
const IMPORT_OR_PKG_LINE = /^\s*(?:package|import|from\s+\S+\s+import|use\s+|extern\s+crate|include\b)/;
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
    OWNER_LINK = 0.25,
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
const ABOUT_TOP_LEVEL =
    /\b(?:export\s+default|regist(?:er|ry|ration)|table|mapping|routes?|middleware|config|defaults?|macro|plugin|globals?|schema|init|bootstrap|entrypoint)\b/i;
const ABOUT_CLASSES =
    /\b(?:class(?:es)?|error\s+class|subclass(?:es)?)\b|\b(?:which|what(?:'s|\s+is)?|name\s+of\s+(?:the\s+)?)\s+(?:[a-z]+\s+){0,2}exceptions?\b/i;
const COMMENT_OR_BLANK_LINE = /^\s*(?:$|\/\/|\/\*|\*\/|\*|#(?!\[)|--|"""|''')/;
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
    if (intents.aboutClasses && node.kind === "class") return DECL_ASKED_FOR;
    if (intents.aboutTopLevel && TOP_LEVEL_DECL_KINDS.has(node.kind)) return 1;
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
function scoreWords(hot, store, { telling, everyday, exact }, nodeOf, within, intents) {
    const { docs } = hot,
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
    const addWord = (word, pairs, idf, share) => {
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
        let word = asked;
        let posting = readCachedPosting(hot, store, word);
        if (!posting.pairs.length && word.length >= MIN_CORRECTED && !exact.has(word)) {
            word = readCachedClosest(hot, store, asked) ?? asked;
            if (word !== asked) corrected.set(asked, word);
            posting = telling.has(word)
                ? { pairs: [], idf: Math.log(1 + docs.nodeIds.size) }
                : readCachedPosting(hot, store, word);
        }
        rarity.set(word, addWord(word, posting.pairs, posting.idf, 1));
    }
    for (const word of everyday) {
        const posting = readCachedPosting(hot, store, word);
        addWord(word, posting.pairs, posting.idf, EVERYDAY);
    }
    for (const [id, entry] of found) if (!entry) found.delete(id);
    return { found, rarity, corrected, size: docs.nodeIds.size };
}

const topLevelLineCache = new WeakMap();

function topLevelCodeInfo(read, graph, path) {
    const lines = read?.(path);
    if (!lines?.length) return null;
    const cached = topLevelLineCache.get(lines);
    if (cached && cached.graph === graph) return cached;
    const inside = new Uint8Array(lines.length + 1);
    for (const n of graph?._nodesByPath?.get(path) ?? []) {
        if (!n?.path || !n.span || isFileLikeNode(n) || isArtifactNode(n)) continue;
        const span = parseNodeSpan(n);
        if (span) {
            const end = Math.min(span.end, lines.length);
            for (let l = Math.max(1, startWithComment(span, lines)); l <= end; l++) inside[l] = 1;
        }
    }
    const topLines = [];
    for (let i = 0; i < lines.length; i++) {
        if (inside[i + 1]) continue;
        const text = lines[i];
        if (COMMENT_OR_BLANK_LINE.test(text) || IMPORT_OR_PKG_LINE.test(text)) continue;
        topLines.push(text);
    }
    const info = { graph, topLines, topWords: new Set(), scannedIdx: 0 };
    topLevelLineCache.set(lines, info);
    return info;
}

function compileIdentRe(token) {
    const esc = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![A-Za-z0-9_$])${esc}(?![A-Za-z0-9_$])`);
}

function hasTopLevelMatchedCodeWord(info, matched, guessed) {
    for (const w of matched) {
        if (!guessed.has(w) && info.topWords.has(w)) return true;
    }
    const { topLines, topWords } = info;
    while (info.scannedIdx < topLines.length) {
        const text = topLines[info.scannedIdx++];
        let hit = false;
        for (const w of searchWords(text)) {
            topWords.add(w);
            if (!guessed.has(w) && matched.has(w)) hit = true;
        }
        if (hit) return true;
    }
    return false;
}

function cachedWordSet(cache, key, fn) {
    let set = cache?.get(key);
    if (set) return set;
    set = new Set(fn(key));
    cache?.set(key, set);
    return set;
}

/** Gently boosts symbols whose own name directly matches telling query words (countering BM25 TF saturation). */
function boostNameMatches(
    found,
    rarity,
    corrected,
    { codeTokens = [], read = null, graph = null, aboutTopLevel = false, aboutTests = false } = {},
) {
    const guessed = new Set(corrected.values());
    const nameCache = graph ? (graph._nameWordSetCache ??= new Map()) : null;
    const pathCache = graph ? (graph._pathWordSetCache ??= new Map()) : null;
    const tokenWords = codeTokens.map((tok) => {
        const words = nameWords(tok);
        const requiredWords = words.filter((w) => rarity.has(w) && !guessed.has(w));
        return {
            tok,
            identRe: compileIdentRe(tok),
            words,
            requiredWords,
            flat: isCompound(tok) ? tok.replaceAll("_", "").toLowerCase() : null,
        };
    });
    for (const entry of found.values()) {
        const { node, matched, factor } = entry;
        if (!matched.size || node.kind === "doc") continue;
        if (isFileLikeNode(node)) {
            const pathWords = cachedWordSet(pathCache, node.path, searchWords);
            const hasTopLevelWordMatch = [...matched].some((w) => !guessed.has(w) && !pathWords.has(w));
            if (!hasTopLevelWordMatch) continue;
            const matchedTokens = [];
            for (const tw of tokenWords) {
                if (!tw.requiredWords.length || !tw.requiredWords.every((w) => matched.has(w))) continue;
                matchedTokens.push(tw);
            }
            if (!aboutTopLevel && !matchedTokens.length) continue;
            const skipTestRead = !aboutTests && !matchedTokens.length && isTestPath(node.path);
            const topInfo = read && graph && !skipTestRead ? topLevelCodeInfo(read, graph, node.path) : null;
            if (aboutTopLevel && (topInfo ? hasTopLevelMatchedCodeWord(topInfo, matched, guessed) : !skipTestRead)) {
                entry.score *= 1 / DECLARATION;
            }
            if (!matchedTokens.length) continue;
            let nameIdf = 0;
            for (const { identRe, requiredWords, flat } of matchedTokens) {
                const literalHit = topInfo
                    ? topInfo.topLines.some((text) => identRe.test(text))
                    : Boolean(flat && !guessed.has(flat) && matched.has(flat) && !pathWords.has(flat));
                if (!literalHit) continue;
                for (const w of requiredWords) nameIdf += rarity.get(w) ?? 0;
            }
            if (nameIdf > 0) entry.score += factor * NAME_MATCH_BONUS * nameIdf;
            continue;
        }
        const nWords = cachedWordSet(nameCache, node.name, nameWords);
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
        if (
            node &&
            ((intents.aboutClasses && node.kind === "class") || (intents.aboutTypes && TYPE_KINDS.has(node.kind)))
        )
            credit(id, OWNER_LINK * b1);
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
export function rank(outDir, question, { nodeOf, idx, within, repoWords, root, graph, read: providedRead }) {
    const store = openSearchIndex(outDir);
    if (!store) return null;
    const { hot } = getHotSearchState(outDir, store);
    const text = question.slice(0, MAX_QUESTION),
        words = wordsOfQuestion(text, { repoWords }),
        intents = {
            aboutTests: ABOUT_TESTS.test(text),
            aboutExamples: ABOUT_EXAMPLES.test(text),
            aboutTypes: ABOUT_TYPES.test(text),
            aboutConstants: ABOUT_CONSTANTS.test(text),
            aboutTopLevel: ABOUT_TOP_LEVEL.test(text),
            aboutClasses: ABOUT_CLASSES.test(text),
        };
    const { found, rarity, corrected, size } = scoreWords(
        hot,
        store,
        words,
        (id) => nodeOf(id) ?? sectionFromId(id),
        within,
        intents,
    );
    const sections = takeSections(found);
    applyCentralityPrior(found, getCachedCentrality(hot, idx, nodeOf), intents);
    const codeTokens = [...codeNames(text)].filter((n) => n.length >= 2);
    const read =
        providedRead ??
        (root && (codeTokens.length || intents.aboutTopLevel)
            ? fileReader(root, { lineCache: graph ? (graph._lineCache ??= new Map()) : undefined })
            : null);
    boostNameMatches(found, rarity, corrected, {
        codeTokens,
        read,
        graph,
        aboutTopLevel: intents.aboutTopLevel,
        aboutTests: intents.aboutTests,
    });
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
