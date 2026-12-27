/**
 * Normalized AST-shingle clone & sub-block duplicate detector (`src/health/clones.js`).
 */
import { computeNormalizedShingles, queryAstShingles } from "../storage/sqlite-store.js";
import { COMMENT_TYPES, FN_TYPES, getFnName, nodeSlice, spanTouchesLines, walkTreeCursor } from "./ast-cursor.js";
import { classifyZone } from "./store.js";

const DEFAULT_FN_THRESHOLD = 0.85;
const DEFAULT_SUBBLOCK_THRESHOLD = 0.85;
const DEFAULT_REINVENTION_THRESHOLD = 0.90;
const MIN_FN_TOKENS = 52;
const MIN_SUBBLOCK_TOKENS = 48;
const MIN_SUBBLOCK_STATEMENTS = 10;
const DRIFT_AGE_GAP_MS = 7 * 24 * 60 * 60 * 1000;
const EPS = 1e-12;
const DF_KEY_SCALE = 4294967296;
const TYPE_DECL_CLONE_RE = /\.d\.(?:ts|mts|cts|luau)$/i;
const MIN_CLONE_SPAN_LINES = 8;

const MIN_SHARED_WORDS = 0.9;
const COMMENT_RE = /\/\*[\s\S]*?\*\/|(?:\/\/|^\s*(?:#|--)).*$/gm;
/** What a renamed copy keeps: values, members, called names and constants. Parameters and local variables may differ. */
const KEPT_WORD_RE = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|(?<![\w$])\d[\w.]*|(?<=(?<!\.)\.|->|::)[A-Za-z_$][\w$]*|(?<![\w$])[A-Za-z_$][\w$]*(?=\s*\()|(?<![\w$])[A-Z][A-Z0-9_]{2,}(?![\w$])/g;
const NOT_CALLED = new Set(["if", "for", "while", "switch", "return", "catch", "function", "func", "fn", "def", "elif", "match", "and", "or", "not", "in", "await", "typeof"]);

const SUBBLOCK_TYPES = new Set(["statement_block", "block", "suite", "compound_statement", "block_expression"]);

function keptWords(text, name) {
    const counts = new Map();
    for (const [word] of text.replace(COMMENT_RE, "").matchAll(KEPT_WORD_RE)) if (word !== name && !NOT_CALLED.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
    return counts;
}

/** Two pieces of code with the same shape are only copies if they also use the same names and values. */
function isCopy(a, b) {
    if (!a.text || !b.text) return false;
    const other = keptWords(b.text, b.name), all = new Set(other.keys());
    let shared = 0, total = 0;
    const own = keptWords(a.text, a.name);
    for (const word of own.keys()) all.add(word);
    for (const word of all) {
        shared += Math.min(own.get(word) ?? 0, other.get(word) ?? 0);
        total += Math.max(own.get(word) ?? 0, other.get(word) ?? 0);
    }
    return shared >= total * MIN_SHARED_WORDS;
}

const nameOf = (id) => symLabel(id).split(".").pop();
const codeOf = (item, read) => ({ name: nameOf(item.symbolId), text: (read?.(item.file) ?? []).slice(item.startLine - 1, item.endLine).join("\n") });

/** Exact Jaccard similarity over two sorted `Uint32Array` hash sets in O(|A| + |B|), with optional upper-bound pruning. */
export function jaccardSortedUint32(a, b, minThreshold = 0) {
    if (!a || !b || a.length === 0 || b.length === 0) return 0;
    const la = a.length, lb = b.length;
    let minInter = 0;
    if (minThreshold > 0) {
        const minLen = la < lb ? la : lb;
        const maxLen = la > lb ? la : lb;
        if (minLen + EPS < minThreshold * maxLen) return 0;
        minInter = Math.ceil((minThreshold * (la + lb)) / (1 + minThreshold) - EPS);
    }
    let i = 0, j = 0, inter = 0;
    while (i < la && j < lb) {
        const va = a[i], vb = b[j];
        if (va === vb) { inter++; i++; j++; }
        else if (va < vb) i++;
        else j++;
        if (minInter > 0) {
            const remA = la - i, remB = lb - j;
            if (inter + (remA < remB ? remA : remB) < minInter) return 0;
        }
    }
    const union = la + lb - inter;
    return union > 0 ? inter / union : 0;
}

function sortHashesByDf(hashes, df) {
    const len = hashes.length;
    const packed = new Float64Array(len);
    for (let k = 0; k < len; k++) packed[k] = (df?.get(hashes[k]) || 0) * DF_KEY_SCALE + hashes[k];
    packed.sort();
    const out = new Uint32Array(len);
    for (let k = 0; k < len; k++) out[k] = packed[k] % DF_KEY_SCALE;
    return out;
}

function prefixLength(len, threshold) {
    if (len <= 0) return 0;
    return Math.max(1, Math.min(len, len - Math.ceil(threshold * len - EPS) + 1));
}

export function buildShinglePrefixIndex(items, threshold, opts = null) {
    const minDf = opts?.skipUnique ? 2 : 1;
    const df = new Map();
    for (const item of items) {
        if (!item.hashes || item.hashes.length < 4) continue;
        for (let k = 0; k < item.hashes.length; k++) df.set(item.hashes[k], (df.get(item.hashes[k]) || 0) + 1);
    }
    const postings = new Map();
    const orderedByItem = new Array(items.length);
    for (let idx = 0; idx < items.length; idx++) {
        const hashes = items[idx].hashes;
        if (!hashes || hashes.length < 4) continue;
        const ordered = sortHashesByDf(hashes, df);
        orderedByItem[idx] = ordered;
        const pLen = prefixLength(ordered.length, threshold);
        for (let k = 0; k < pLen; k++) {
            const h = ordered[k];
            if ((df.get(h) || 0) < minDf) continue;
            let list = postings.get(h);
            if (!list) postings.set(h, (list = []));
            list.push(idx);
        }
    }
    return { items, postings, df, orderedByItem, threshold };
}

export function queryPrefixIndex(index, queryHashes, threshold, isAccepted = () => true) {
    if (!index || !queryHashes || queryHashes.length < 4) return null;
    const effThreshold = Math.max(threshold, index.threshold);
    const ordered = sortHashesByDf(queryHashes, index.df);
    const pLen = prefixLength(ordered.length, effThreshold);
    const seen = new Set();
    let best = null;
    for (let k = 0; k < pLen; k++) {
        const list = index.postings.get(ordered[k]);
        if (!list) continue;
        for (const candIdx of list) {
            if (seen.has(candIdx)) continue;
            seen.add(candIdx);
            const cand = index.items[candIdx];
            const sim = jaccardSortedUint32(queryHashes, cand.hashes, effThreshold);
            if (sim + EPS >= effThreshold && (!best || sim > best.similarity) && isAccepted(cand)) best = { candidate: cand, similarity: sim };
        }
    }
    return best;
}

const shingleIndexCache = new Map();


function getCachedRepoShingleIndex(store, threshold = DEFAULT_REINVENTION_THRESHOLD, minTokens = 28) {
    if (!store) return null;
    let revKey = "0";
    try {
        const v = store.db?.prepare?.("SELECT value FROM meta WHERE key = 'graph_version'").get()?.value ?? "0";
        const row = store.db?.prepare?.("SELECT COUNT(*) AS c, COALESCE(MAX(rowid), 0) AS m FROM ast_shingles").get();
        const dv = store.db?.prepare?.("PRAGMA data_version").get()?.data_version ?? 0;
        revKey = `${v}:${row?.c ?? 0}:${row?.m ?? 0}:${dv}`;
    } catch { /* ignore */ }
    const cacheKey = `${store.dbPath ?? store.outDir ?? store.path ?? "mem"}|${revKey}|${threshold}|${minTokens}`;
    const hit = shingleIndexCache.get(cacheKey);
    if (hit) return hit;
    const prodRows = queryAstShingles(store, null, { minTokens }).filter((r) => classifyZone(r.file) === "production");
    const index = buildShinglePrefixIndex(prodRows, threshold);
    if (shingleIndexCache.size >= 4) shingleIndexCache.delete(shingleIndexCache.keys().next().value);
    shingleIndexCache.set(cacheKey, index);
    return index;
}

function extractAstFunctionSlices(root, touchedLines = null) {
    if (!root) return [];
    const out = [];
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (!node) continue;
        const startLine = node.startPosition.row + 1, endLine = node.endPosition.row + 1;
        if (touchedLines?.size && !spanTouchesLines(startLine, endLine, touchedLines)) continue;
        if (FN_TYPES.has(node.type)) {
            if (endLine - startLine >= 3) {
                out.push({ name: getFnName(node) ?? `fn@L${startLine}`, startLine, endLine, text: node.text || "" });
            }
        }
        for (let i = (node.namedChildCount || 0) - 1; i >= 0; i--) stack.push(node.namedChild(i));
    }
    return out;
}

export function extractSubBlockShingles(filePath, root, minStatements = MIN_SUBBLOCK_STATEMENTS, minTokens = MIN_SUBBLOCK_TOKENS, content = null) {
    if (!root) return [];
    const items = [];
    walkTreeCursor(root, (cursor) => {
        const spanRows = (cursor.endPosition?.row ?? 0) - (cursor.startPosition?.row ?? 0) + 1;
        if (spanRows < minStatements) return true;
        if (!SUBBLOCK_TYPES.has(cursor.nodeType)) return false;
        const node = cursor.currentNode;
        const count = node.namedChildCount || 0;
        if (count < minStatements) return false;
        const stmts = [];
        for (let i = 0; i < count; i++) {
            const ch = node.namedChild(i);
            if (ch && !COMMENT_TYPES.has(ch.type)) stmts.push(ch);
        }
        if (stmts.length < minStatements) return false;
        const startLine = (stmts[0].startPosition?.row ?? 0) + 1;
        const endLine = (stmts[stmts.length - 1].endPosition?.row ?? 0) + 1;
        const parent = node.parent;
        const parentSpan = parent ? ((parent.endPosition?.row ?? 0) - (parent.startPosition?.row ?? 0) + 1) : 0;
        if (!parent || !FN_TYPES.has(parent.type) || parentSpan >= (endLine - startLine + 1) + 8) {
            const { tokenCount, hashes } = computeNormalizedShingles(nodeSlice(node, content));
            if (tokenCount >= minTokens && hashes.length >= 6) {
                items.push({ file: filePath, symbolId: `${filePath}#block@L${startLine}-L${endLine}`, kind: "subblock", startLine, endLine, tokenCount, hashes });
            }
        }
        return false;
    });
    return items;
}

const symLabel = (id) => (id.includes("#") ? id.split("#")[1] : id);

export function findFastHelperReinvention(filePath, root, {
    store = null, read = null, touchedLines = null, threshold = DEFAULT_REINVENTION_THRESHOLD, minTokens = 28,
} = {}) {
    if (!store || !root || !read) return [];
    const normFile = String(filePath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
    const zone = classifyZone(normFile);
    if (zone === "test" || zone === "generated" || zone === "vendor") return [];
    const queries = [];
    for (const sl of extractAstFunctionSlices(root, touchedLines)) {
        const { tokenCount, hashes } = computeNormalizedShingles(sl.text);
        if (tokenCount >= minTokens && hashes.length >= 6) queries.push({ sl, hashes });
    }
    if (queries.length === 0) return [];
    const index = getCachedRepoShingleIndex(store, threshold, minTokens);
    if (!index || index.items.length === 0) return [];

    const findings = [];
    const isSelf = (cand) => cand.file === normFile || normFile.endsWith(`/${cand.file}`);
    for (const { sl, hashes } of queries) {
        const match = queryPrefixIndex(index, hashes, threshold, (cand) => !isSelf(cand) && isCopy(sl, codeOf(cand, read)));
        if (!match) continue;
        const pct = Math.round(match.similarity * 100);
        const targetSym = symLabel(match.candidate.symbolId);
        findings.push({
            rule: "helper_reinvention", category: "duplication", severity: pct >= 95 ? "high" : "medium",
            file: filePath, line: sl.startLine, endLine: sl.endLine, symbol: sl.name,
            message: `Function \`${sl.name}\` copies the existing helper \`${targetSym}\` in ${match.candidate.file}:L${match.candidate.startLine} (${pct}% the same). Use that one.`,
        });
    }
    return findings;
}

function pairHasCloneDrift(a, b, gitHistory) {
    const stA = gitHistory?.files?.[a.file];
    const stB = gitHistory?.files?.[b.file];
    return Boolean(stA && stB && Math.abs((stA.lastAt || 0) - (stB.lastAt || 0)) >= DRIFT_AGE_GAP_MS && stA.commits !== stB.commits);
}

function collectCandidateIndices(index, i, threshold) {
    const ordered = index.orderedByItem[i];
    if (!ordered || ordered.length < 6) return null;
    const pLen = prefixLength(ordered.length, threshold);
    const candidates = new Set();
    for (let k = 0; k < pLen; k++) {
        const list = index.postings.get(ordered[k]);
        if (!list) continue;
        if (list.length > 120) continue;
        for (let j = 0; j < list.length; j++) if (list[j] > i) candidates.add(list[j]);
    }
    return candidates;
}

function buildCloneFinding(a, b, sim, ruleName, gitHistory) {
    const pct = Math.round(sim * 100);
    const drifted = pairHasCloneDrift(a, b, gitHistory);
    const symA = symLabel(a.symbolId), symB = symLabel(b.symbolId);
    const label = ruleName === "subblock_clone" ? "Duplicate code block" : "Copied function";
    return {
        rule: drifted ? "clone_drift" : ruleName, category: "duplication",
        severity: drifted || pct >= 92 ? "high" : "medium",
        file: a.file, line: a.startLine, endLine: a.endLine, symbol: symA,
        message: drifted
            ? `Drifted clone (${pct}% similar): \`${symA}\` duplicates \`${symB}\` in ${b.file}:L${b.startLine}-L${b.endLine} and one copy evolved independently.`
            : `${label} (${pct}% similar): \`${symA}\` duplicates \`${symB}\` in ${b.file}:L${b.startLine}-L${b.endLine}.`,
        meta: { similarity: pct, twinFile: b.file, twinLine: b.startLine, twinSymbol: symB },
    };
}

function findPairsViaPrefixIndex(items, threshold, ruleName, gitHistory, read) {
    if (items.length < 2) return [];
    const index = buildShinglePrefixIndex(items, threshold, { skipUnique: true });
    const findings = [];
    const reported = new Set();
    for (let i = 0; i < items.length; i++) {
        const candidates = collectCandidateIndices(index, i, threshold);
        if (!candidates || candidates.size === 0) continue;
        const a = items[i], aReported = reported.has(i), aLen = a.hashes.length;
        for (const j of candidates) {
            if (aReported && reported.has(j)) continue;
            const b = items[j];
            if (a.file === b.file && a.startLine <= b.endLine && b.startLine <= a.endLine) continue;
            const bLen = b.hashes.length;
            if (Math.min(aLen, bLen) + EPS < threshold * Math.max(aLen, bLen)) continue;
            const sim = jaccardSortedUint32(a.hashes, b.hashes, threshold);
            if (sim + EPS < threshold || !isCopy(codeOf(a, read), codeOf(b, read))) continue;
            reported.add(i);
            reported.add(j);
            findings.push(buildCloneFinding(a, b, sim, ruleName, gitHistory));
        }
    }
    return findings;
}

export function detectAstClones({
    store = null, read = null, astRootsByFile = null, precomputedSubblocks = null, gitHistory = null,
    fileFilter = null, fnThreshold = DEFAULT_FN_THRESHOLD, subblockThreshold = DEFAULT_SUBBLOCK_THRESHOLD,
} = {}) {
    const fnItems = [];
    const keepFile = (f) => !TYPE_DECL_CLONE_RE.test(f || "") && classifyZone(f) === "production" && (!fileFilter || fileFilter(f));
    if (store) {
        for (const r of queryAstShingles(store, null, { minTokens: MIN_FN_TOKENS })) {
            if (keepFile(r.file) && (r.endLine - r.startLine + 1) >= MIN_CLONE_SPAN_LINES) fnItems.push(r);
        }
    } else if (astRootsByFile) {
        for (const [filePath, root] of astRootsByFile) {
            if (!keepFile(filePath)) continue;
            for (const sl of extractAstFunctionSlices(root)) {
                if ((sl.endLine - sl.startLine + 1) < MIN_CLONE_SPAN_LINES) continue;
                const { tokenCount, hashes } = computeNormalizedShingles(sl.text);
                if (tokenCount >= MIN_FN_TOKENS && hashes.length >= 6) {
                    fnItems.push({ file: filePath, symbolId: `${filePath}#${sl.name}`, kind: "function", startLine: sl.startLine, endLine: sl.endLine, tokenCount, hashes });
                }
            }
        }
    }
    const subblockItems = Array.isArray(precomputedSubblocks) ? [...precomputedSubblocks] : [];
    if (subblockItems.length === 0 && astRootsByFile) {
        for (const [filePath, root] of astRootsByFile) {
            if (classifyZone(filePath) === "production" && (!fileFilter || fileFilter(filePath))) {
                subblockItems.push(...extractSubBlockShingles(filePath, root));
            }
        }
    }
    return [
        ...findPairsViaPrefixIndex(fnItems, fnThreshold, "ast_clone", gitHistory, read),
        ...findPairsViaPrefixIndex(subblockItems, subblockThreshold, "subblock_clone", gitHistory, read),
    ];
}
