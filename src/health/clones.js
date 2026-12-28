/** Finds functions and blocks that are copies of each other. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
    computeFileShingles,
    computeNormalizedShingles,
    createAstShinglesBatchWriter,
    decodeShingleHashes,
    getSqliteMeta,
    openSqliteStore,
    queryAstShingles,
    setSqliteMetaMany,
    withSqliteTransaction,
} from "../storage/sqlite-store.js";
import { COMMENT_TYPES, FN_TYPES, getFnName, nodeSlice, spanTouchesLines, walkTreeCursor } from "./ast-cursor.js";
import { classifyZone } from "./store.js";

const DEFAULT_FN_THRESHOLD = 0.85;
const DEFAULT_SUBBLOCK_THRESHOLD = 0.85;
const DEFAULT_REINVENTION_THRESHOLD = 0.9;
const MIN_FN_TOKENS = 52;
const MIN_SUBBLOCK_TOKENS = 48;
const MIN_SUBBLOCK_STATEMENTS = 10;
const EPS = 1e-12;
const DF_KEY_SCALE = 4294967296;
const TYPE_DECL_CLONE_RE = /\.d\.(?:ts|mts|cts|luau)$/i;
const MIN_CLONE_SPAN_LINES = 8;

const MIN_SHARED_WORDS = 0.9;
const COMMENT_RE = /\/\*[\s\S]*?\*\/|(?:\/\/|^\s*(?:#|--)).*$/gm;
/**
 * What a renamed copy keeps: values, members, called names and constants. Parameters and local variables may differ.
 */
const KEPT_WORD_RE =
    /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|(?<![\w$])\d[\w.]*|(?<=(?<!\.)\.|->|::)[A-Za-z_$][\w$]*|(?<![\w$])[A-Za-z_$][\w$]*(?=\s*\()|(?<![\w$])[A-Z][A-Z0-9_]{2,}(?![\w$])/g;
const NOT_CALLED = new Set([
    "if",
    "for",
    "while",
    "switch",
    "return",
    "catch",
    "function",
    "func",
    "fn",
    "def",
    "elif",
    "match",
    "and",
    "or",
    "not",
    "in",
    "await",
    "typeof",
]);

const SUBBLOCK_TYPES = new Set(["statement_block", "block", "suite", "compound_statement", "block_expression"]);

function keptWords(text, name) {
    const counts = new Map();
    for (const [word] of text.replace(COMMENT_RE, "").matchAll(KEPT_WORD_RE))
        if (word !== name && !NOT_CALLED.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
    return counts;
}

/**
 * How much of the names and values of two pieces of code is the same, from 0 to 1. The same shape alone does not make a
 * copy.
 */
function sharedWords(a, b) {
    if (!a.text || !b.text) return 0;
    const other = keptWords(b.text, b.name),
        all = new Set(other.keys());
    let shared = 0,
        total = 0;
    const own = keptWords(a.text, a.name);
    for (const word of own.keys()) all.add(word);
    for (const word of all) {
        shared += Math.min(own.get(word) ?? 0, other.get(word) ?? 0);
        total += Math.max(own.get(word) ?? 0, other.get(word) ?? 0);
    }
    return total ? shared / total : 1;
}
const isCopy = (a, b) => sharedWords(a, b) >= MIN_SHARED_WORDS;

const nameOf = (id) => symLabel(id).split(".").pop();
const codeOf = (item, read) => ({
    name: nameOf(item.symbolId),
    text: (read?.(item.file) ?? []).slice(item.startLine - 1, item.endLine).join("\n"),
});

/**
 * Exact Jaccard similarity over two sorted `Uint32Array` hash sets in O(|A| + |B|), with optional upper-bound pruning.
 */
export function jaccardSortedUint32(a, b, minThreshold = 0) {
    if (!a || !b || a.length === 0 || b.length === 0) return 0;
    const la = a.length,
        lb = b.length;
    let minInter = 0;
    if (minThreshold > 0) {
        const minLen = la < lb ? la : lb;
        const maxLen = la > lb ? la : lb;
        if (minLen + EPS < minThreshold * maxLen) return 0;
        minInter = Math.ceil((minThreshold * (la + lb)) / (1 + minThreshold) - EPS);
    }
    let i = 0,
        j = 0,
        inter = 0;
    while (i < la && j < lb) {
        const va = a[i],
            vb = b[j];
        if (va === vb) {
            inter++;
            i++;
            j++;
        } else if (va < vb) i++;
        else j++;
        if (minInter > 0) {
            const remA = la - i,
                remB = lb - j;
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
            if (sim + EPS >= effThreshold && (!best || sim > best.similarity) && isAccepted(cand))
                best = { candidate: cand, similarity: sim };
        }
    }
    return best;
}

const shingleIndexCache = new Map();
const SHINGLE_HYDRATE_KINDS_SQL = "'function','method','class','struct','interface','trait','impl','module'";
const DEFAULT_FAST_GUARD_HYDRATE_MAX_FILES = 256;

function readShingleMetaState(store) {
    if (!store?.db) return { graphVersion: "0", shinglesVersion: null, count: 0, dataVersion: 0 };
    try {
        const graphVersion = getSqliteMeta(store, "graph_version") ?? "0";
        const shinglesVersion = getSqliteMeta(store, "shingles_graph_version");
        const count = Number(store.db.prepare("SELECT COUNT(*) AS c FROM ast_shingles").get()?.c ?? 0);
        const dataVersion = Number(store.db.prepare("PRAGMA data_version").get()?.data_version ?? 0);
        return { graphVersion, shinglesVersion, count, dataVersion };
    } catch {
        return { graphVersion: "0", shinglesVersion: null, count: 0, dataVersion: 0 };
    }
}

function shinglesNeedHydration({ graphVersion, shinglesVersion, count }) {
    if (shinglesVersion && shinglesVersion === graphVersion) return false;
    // Legacy DBs or tests that populated ast_shingles without setting shingles_graph_version.
    if (shinglesVersion === null && count > 0) return false;
    return true;
}

function loadEligibleNodesByFile(store, graph = null, onlyProduction = false) {
    const byFile = new Map();
    const addNode = (node) => {
        if (!node?.path || node.artifact === true) return;
        if (onlyProduction && classifyZone(node.path) !== "production") return;
        let list = byFile.get(node.path);
        if (!list) {
            list = [];
            byFile.set(node.path, list);
        }
        list.push(node);
    };
    if (Array.isArray(graph?.nodes) && graph.nodes.length > 0) {
        for (let i = 0; i < graph.nodes.length; i++) addNode(graph.nodes[i]);
        return byFile;
    }
    if (!store?.db) return byFile;
    try {
        const rows = store.db
            .prepare(
                `SELECT id, path, kind, span FROM graph_nodes WHERE kind IN (${SHINGLE_HYDRATE_KINDS_SQL}) AND (extra_json IS NULL OR extra_json NOT LIKE '%"artifact":true%')`,
            )
            .all();
        for (let i = 0; i < rows.length; i++) addNode(rows[i]);
    } catch {
        /* missing table or schema */
    }
    return byFile;
}

function readFileSourceForShingles(rel, { fileContents = null, read = null, repoRoot = null }) {
    if (fileContents?.has(rel)) return fileContents.get(rel);
    if (typeof read === "function") {
        const lines = read(rel);
        if (Array.isArray(lines) && lines.length > 0) return lines.join("\n");
    }
    if (repoRoot) {
        try {
            return readFileSync(join(repoRoot, rel), "utf8");
        } catch {
            /* unreadable */
        }
    }
    return null;
}

function resolveWritableShingleStore(store, contextDir) {
    if (!store.readOnly) return store;
    const targetDir = contextDir || store.outDir || null;
    if (!targetDir) return null;
    try {
        const upgraded = openSqliteStore(targetDir, { create: false, readOnly: false });
        return upgraded && !upgraded.readOnly ? upgraded : null;
    } catch {
        return null;
    }
}

function persistHydratedShingles(store, contextDir, rawRows, graphVersion) {
    const rwStore = resolveWritableShingleStore(store, contextDir);
    if (!rwStore) return;
    try {
        withSqliteTransaction(rwStore, () => {
            const writer = createAstShinglesBatchWriter(rwStore, { clearAll: true });
            for (let i = 0; i < rawRows.length; i++) {
                const r = rawRows[i];
                writer.push(r.file, r.id, r.kind, r.startLine, r.endLine, r.tokenCount, r.blob);
            }
            writer.flush();
            setSqliteMetaMany(rwStore, { shingles_graph_version: graphVersion });
        });
    } catch {
        /* read-only filesystem or locked DB: fall back to in-memory rows */
    }
}

/**
 * Lazily computes and (when writable) persists `ast_shingles` for a store whose cold build skipped shingles.
 * Returns hydrated rows in `queryAstShingles` shape, or `null` when already hydrated in SQLite.
 */
export function ensureAstShinglesHydrated(
    store,
    {
        contextDir = null,
        repoRoot = null,
        graph = null,
        fileContents = null,
        read = null,
        persist = true,
        onlyProduction = false,
        maxFiles = Infinity,
    } = {},
) {
    if (!store?.db) return null;
    const meta = readShingleMetaState(store);
    if (!shinglesNeedHydration(meta)) return null;
    const byFile = loadEligibleNodesByFile(store, graph, onlyProduction);
    if (byFile.size === 0 || byFile.size > maxFiles) return null;

    const rawRows = [];
    for (const [rel, fileNodes] of byFile) {
        const source = readFileSourceForShingles(rel, { fileContents, read, repoRoot });
        if (!source) continue;
        const computed = computeFileShingles(source, fileNodes);
        for (let i = 0; i < computed.length; i++) rawRows.push({ file: rel, ...computed[i] });
    }

    if (persist && !onlyProduction) persistHydratedShingles(store, contextDir, rawRows, meta.graphVersion);

    return rawRows.map((r) => ({
        file: r.file,
        symbolId: r.id,
        kind: r.kind,
        startLine: r.startLine,
        endLine: r.endLine,
        tokenCount: r.tokenCount,
        hashes: decodeShingleHashes(r.blob),
    }));
}

function getCachedRepoShingleIndex(store, threshold = DEFAULT_REINVENTION_THRESHOLD, minTokens = 28, hydrateOpts = {}) {
    if (!store) return null;
    const meta = readShingleMetaState(store);
    const revKey = `${meta.graphVersion}:${meta.shinglesVersion ?? ""}:${meta.count}:${meta.dataVersion}`;
    const cacheKey = `${store.dbPath ?? store.outDir ?? store.path ?? "mem"}|${revKey}|${threshold}|${minTokens}`;
    const hit = shingleIndexCache.get(cacheKey);
    if (hit) return hit;

    const hydrated = shinglesNeedHydration(meta)
        ? ensureAstShinglesHydrated(store, {
              contextDir: hydrateOpts.contextDir ?? null,
              repoRoot: hydrateOpts.repoRoot ?? null,
              read: hydrateOpts.read ?? null,
              persist: Boolean(hydrateOpts.allowFullHydrate || !store.readOnly),
              onlyProduction: !hydrateOpts.allowFullHydrate,
              maxFiles: hydrateOpts.allowFullHydrate ? Infinity : DEFAULT_FAST_GUARD_HYDRATE_MAX_FILES,
          })
        : null;
    const rows = hydrated
        ? hydrated.filter((r) => r.tokenCount >= minTokens)
        : queryAstShingles(store, null, { minTokens });
    const prodRows = rows.filter((r) => classifyZone(r.file) === "production");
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
        const startLine = node.startPosition.row + 1,
            endLine = node.endPosition.row + 1;
        if (touchedLines?.size && !spanTouchesLines(startLine, endLine, touchedLines)) continue;
        if (FN_TYPES.has(node.type) && endLine - startLine >= 3) {
            out.push({ name: getFnName(node) ?? `fn@L${startLine}`, startLine, endLine, text: node.text || "" });
        }
        for (let i = (node.namedChildCount || 0) - 1; i >= 0; i--) stack.push(node.namedChild(i));
    }
    return out;
}

export function extractSubBlockShingles(
    filePath,
    root,
    minStatements = MIN_SUBBLOCK_STATEMENTS,
    minTokens = MIN_SUBBLOCK_TOKENS,
    content = null,
) {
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
        const parentSpan = parent ? (parent.endPosition?.row ?? 0) - (parent.startPosition?.row ?? 0) + 1 : 0;
        if (!parent || !FN_TYPES.has(parent.type) || parentSpan >= endLine - startLine + 1 + 8) {
            const { tokenCount, hashes } = computeNormalizedShingles(nodeSlice(node, content));
            if (tokenCount >= minTokens && hashes.length >= 6) {
                items.push({
                    file: filePath,
                    symbolId: `${filePath}#block@L${startLine}-L${endLine}`,
                    kind: "subblock",
                    startLine,
                    endLine,
                    tokenCount,
                    hashes,
                });
            }
        }
        return false;
    });
    return items;
}

const symLabel = (id) => (id.includes("#") ? id.split("#")[1] : id);

export function findFastHelperReinvention(
    filePath,
    root,
    {
        store = null,
        read = null,
        repoRoot = null,
        contextDir = null,
        allowFullHydrate = false,
        touchedLines = null,
        threshold = DEFAULT_REINVENTION_THRESHOLD,
        minTokens = 28,
    } = {},
) {
    if (!store || !root || !read) return [];
    const normFile = String(filePath ?? "")
        .replace(/\\/g, "/")
        .replace(/^\.\//, "");
    const zone = classifyZone(normFile);
    if (zone === "test" || zone === "generated" || zone === "vendor") return [];
    const queries = [];
    for (const sl of extractAstFunctionSlices(root, touchedLines)) {
        const { tokenCount, hashes } = computeNormalizedShingles(sl.text);
        if (tokenCount >= minTokens && hashes.length >= 6) queries.push({ sl, hashes });
    }
    if (queries.length === 0) return [];
    const index = getCachedRepoShingleIndex(store, threshold, minTokens, {
        read,
        repoRoot,
        contextDir,
        allowFullHydrate,
    });
    if (!index || index.items.length === 0) return [];

    const findings = [];
    const isSelf = (cand) => cand.file === normFile || normFile.endsWith(`/${cand.file}`);
    for (const { sl, hashes } of queries) {
        const match = queryPrefixIndex(
            index,
            hashes,
            threshold,
            (cand) => !isSelf(cand) && isCopy(sl, codeOf(cand, read)),
        );
        if (!match) continue;
        const pct = Math.round(match.similarity * 100);
        const targetSym = symLabel(match.candidate.symbolId);
        findings.push({
            rule: "helper_reinvention",
            category: "duplication",
            severity: pct >= 95 ? "high" : "medium",
            file: filePath,
            line: sl.startLine,
            endLine: sl.endLine,
            symbol: sl.name,
            message: `Function \`${sl.name}\` copies the existing helper \`${targetSym}\` in ${match.candidate.file}:L${match.candidate.startLine} (${pct}% the same). Use that one.`,
        });
    }
    return findings;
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

function buildCloneFinding(a, b, sim, ruleName) {
    const pct = Math.round(sim * 100);
    const symA = symLabel(a.symbolId),
        symB = symLabel(b.symbolId);
    const label = ruleName === "subblock_clone" ? "Duplicate code block" : "Copied function";
    return {
        rule: ruleName,
        category: "duplication",
        severity: pct >= 92 ? "high" : "medium",
        file: a.file,
        line: a.startLine,
        endLine: a.endLine,
        symbol: symA,
        message: `${label} (${pct}% similar): \`${symA}\` duplicates \`${symB}\` in ${b.file}:L${b.startLine}-L${b.endLine}.`,
        meta: { similarity: pct, twinFile: b.file, twinLine: b.startLine, twinSymbol: symB },
    };
}

function findPairsViaPrefixIndex(items, threshold, ruleName, read) {
    if (items.length < 2) return [];
    const index = buildShinglePrefixIndex(items, threshold, { skipUnique: true });
    const findings = [];
    const reported = new Set();
    for (let i = 0; i < items.length; i++) {
        const candidates = collectCandidateIndices(index, i, threshold);
        if (!candidates || candidates.size === 0) continue;
        const a = items[i],
            aReported = reported.has(i),
            aLen = a.hashes.length;
        for (const j of candidates) {
            if (aReported && reported.has(j)) continue;
            const b = items[j];
            if (a.file === b.file && a.startLine <= b.endLine && b.startLine <= a.endLine) continue;
            const bLen = b.hashes.length;
            if (Math.min(aLen, bLen) + EPS < threshold * Math.max(aLen, bLen)) continue;
            const sim = jaccardSortedUint32(a.hashes, b.hashes, threshold);
            if (sim + EPS < threshold) continue;
            const words = sharedWords(codeOf(a, read), codeOf(b, read));
            if (words < MIN_SHARED_WORDS) continue;
            reported.add(i);
            reported.add(j);
            findings.push(buildCloneFinding(a, b, Math.min(sim, words), ruleName));
        }
    }
    return findings;
}

const COPYABLE_KINDS = new Set(["function", "method", "macro"]);
const isInlineRustTest = (item, read) =>
    item.file.endsWith(".rs") &&
    (read?.(item.file) ?? []).slice(0, item.startLine).some((line) => line.trim() === "#[cfg(test)]");

export function detectAstClones({
    store,
    read = null,
    contextDir = null,
    repoRoot = null,
    graph = null,
    fileContents = null,
    persistShingles = true,
    precomputedSubblocks = [],
    fileFilter = null,
    fnThreshold = DEFAULT_FN_THRESHOLD,
    subblockThreshold = DEFAULT_SUBBLOCK_THRESHOLD,
} = {}) {
    const fnItems = [];
    const keepFile = (f) =>
        !TYPE_DECL_CLONE_RE.test(f || "") && classifyZone(f) === "production" && (!fileFilter || fileFilter(f));
    const hydrated = store
        ? ensureAstShinglesHydrated(store, {
              contextDir,
              repoRoot,
              graph,
              fileContents,
              read,
              persist: persistShingles,
          })
        : null;
    const rows = hydrated
        ? hydrated.filter((r) => r.tokenCount >= MIN_FN_TOKENS)
        : store
          ? queryAstShingles(store, null, { minTokens: MIN_FN_TOKENS })
          : [];
    for (const r of rows) {
        if (
            COPYABLE_KINDS.has(r.kind) &&
            keepFile(r.file) &&
            !isInlineRustTest(r, read) &&
            r.endLine - r.startLine + 1 >= MIN_CLONE_SPAN_LINES
        )
            fnItems.push(r);
    }
    return [
        ...findPairsViaPrefixIndex(fnItems, fnThreshold, "ast_clone", read),
        ...findPairsViaPrefixIndex(precomputedSubblocks, subblockThreshold, "subblock_clone", read),
    ];
}
